// Outbox against a fake device on a network that loses, repeats and reorders.
//
// Run with: npm test.

import { ipcPackets } from "../src/rtc/ipc-sender";
import { Message, Outbox } from "../src/rtc/outbox";
import { Packet } from "../src/proto/packet";
import { check, run } from "./fakes/check";
import { advance, flush } from "./fakes/clock";
import { FakeInbox } from "./fakes/inbox";

const bytes = (text: string) => new TextEncoder().encode(text);

class Setup {
  inbox = new FakeInbox();
  ready = true;
  viewer = "";
  /** The network takes packets, but nothing arrives. */
  down = false;
  old = false;
  sent: Packet[] = [];
  lost: Message[] = [];
  reliable: string[] = [];
  /** `_reliable` loses nothing, but waits here. */
  stalled?: (() => void)[];
  /** What ran, whatever way it came. */
  ran: string[] = [];
  lose: (packet: Packet) => boolean = () => false;
  readonly outbox = new Outbox({
    ready: () => this.ready,
    send: (data, mode) => {
      const packet = Packet.decode(data);
      if (mode === "reliable") {
        const arrive = () => this.onReliable(packet);
        this.stalled ? this.stalled.push(arrive) : arrive();
        return true;
      }
      this.sent.push(packet);
      if (!this.down && !this.old && !this.lose(packet)) {
        const reply = this.take(packet);
        setTimeout(() => this.lose(reply) || this.outbox.receive(reply.confirm!), 5);
      }
      return true;
    },
    viewer: () => this.viewer,
    onLost: (messages) => this.lost.push(...messages),
  });

  text(text: string) {
    this.outbox.send(ipcPackets(bytes(text)));
  }

  private take(packet: Packet) {
    const before = this.inbox.packets.length;
    const reply = this.inbox.take(packet);
    this.ran.push(...this.inbox.packets.slice(before).map(({ raw }) => new TextDecoder().decode(raw)));
    return reply;
  }

  private onReliable(packet: Packet) {
    if (!packet.delivery) {
      const text = new TextDecoder().decode(packet.raw);
      this.reliable.push(text);
      this.ran.push(text);
    } else if (!this.old) {
      this.outbox.receive(this.take(packet).confirm!);
    }
  }

  static async open() {
    const setup = new Setup();
    setup.outbox.start();
    await advance(10);
    return setup;
  }
}

async function main() {
  console.log("[1] each message goes once, and in order");
  {
    const setup = await Setup.open();
    check(setup.sent.length === 1 && setup.sent[0].delivery?.number === 0, "start() opens the session");
    ["a", "b", "c"].forEach((text) => setup.text(text));
    await advance(1000);
    check(setup.inbox.texts().join("") === "abc" && setup.sent.length === 4, "nothing goes again once confirmed");
    const before = setup.sent.length;
    await advance(10_000);
    check(setup.sent.length === before, "and nothing goes while idle");
  }

  console.log("[2] a drop: only the oldest goes again, then the rest at once");
  {
    const setup = await Setup.open();
    setup.down = true;
    const before = setup.sent.length;
    for (let i = 0; i < 20; i++) {
      setup.text(`${i} `);
    }
    await advance(4000);
    check(setup.sent.length - before <= 20 + 41, "20 packets, then 10 a second");
    setup.down = false;
    await advance(115);
    check(setup.inbox.texts().length === 20, "all there about 0.1 s after it is back");
    check(setup.inbox.texts().join("") === Array.from({ length: 20 }, (_, i) => `${i} `).join(""), "in order");
  }

  console.log("[3] a message sent before the channel or the session opens waits");
  {
    const setup = new Setup();
    setup.ready = false;
    setup.outbox.start();
    setup.text("early");
    await advance(3000);
    check(setup.sent.length === 0 && setup.reliable.length === 0, "nothing goes while the channel is closed");
    setup.ready = true;
    await advance(200);
    check(setup.inbox.texts().join() === "early", "then it goes");
  }

  console.log("[4] an older device: _reliable, in order");
  {
    const setup = new Setup();
    setup.old = true;
    setup.outbox.start();
    setup.text("a");
    setup.text("b");
    await advance(1500);
    check(setup.reliable.length === 0, "not yet after 1.5 s: the network may be down");
    await advance(700);
    check(setup.reliable.join("") === "ab", "after 20 hellos without a Confirm");
    setup.text("c");
    check(setup.reliable.join("") === "abc", "then at once");
    setup.old = false;
    await advance(1000);
    setup.text("d");
    await advance(10);
    setup.text("e");
    await advance(10);
    check(setup.reliable.join("") === "abcd" && setup.inbox.texts().join("") === "e", "back to _lossy once it confirms");
    setup.outbox.stop();
    setup.old = true;
    setup.outbox.start();
    setup.text("f");
    await advance(10_000);
    check(setup.reliable.join("") === "abcd", "and it is not taken for an older one again");
  }

  console.log("[4b] back to _lossy only after what went on _reliable");
  {
    const setup = new Setup();
    setup.down = true;
    setup.outbox.start();
    await advance(3500);
    setup.stalled = [];
    setup.down = false;
    setup.text("start ");
    await advance(50);
    setup.text("stop ");
    await advance(3000);
    check(setup.ran.length === 0, "the second waits for the first");
    setup.stalled.splice(0).forEach((arrive) => arrive());
    setup.stalled = undefined;
    await advance(100);
    check(setup.ran.join("") === "start stop ", "then they run in order");
  }

  console.log("[4c] the channel closes before the first Confirm");
  {
    const setup = new Setup();
    setup.down = true;
    setup.outbox.start();
    setup.text("early");
    await advance(300);
    setup.ready = false;
    await advance(5000);
    setup.down = false;
    setup.ready = true;
    await advance(200);
    check(setup.ran.join() === "early" && setup.reliable.length === 0, "the message waits for it, and then goes on _lossy");
  }

  console.log("[5] a restarted device: what it may have run does not go again");
  {
    const setup = await Setup.open();
    setup.down = true;
    setup.text("sent");
    setup.inbox.forget();
    setup.down = false;
    await advance(200);
    check(setup.inbox.packets.length === 0 && setup.lost.length === 1, "reported, not run");
    setup.text("new");
    await advance(200);
    check(setup.inbox.texts().join() === "new", "the next one runs");
    // The device runs the second once the first is given up. Then it restarts, and its Confirm is lost.
    setup.lose = ({ delivery, confirm }) => delivery?.packet?.requestId === "gone" || Boolean(confirm && confirm.number > 1);
    setup.outbox.send([Packet.create({ requestId: "gone" })]);
    setup.text("once");
    await advance(50);
    setup.outbox.forget("gone");
    await advance(100);
    setup.inbox.forget();
    setup.lose = () => false;
    await advance(500);
    check(setup.ran.join() === "new,once", "a restart does not run one again");
  }

  console.log("[6] a new name at the device opens a new session");
  {
    const setup = await Setup.open();
    setup.viewer = "me-2";
    setup.text("hello");
    await advance(200);
    check(setup.inbox.texts().join() === "hello" && setup.inbox.viewers.has("me-2") && setup.lost.length === 0, "nothing is lost");
  }

  console.log("[7] forget and stop");
  {
    const setup = await Setup.open();
    const request = (requestId: string) => [Packet.create({ requestId })];
    setup.lose = ({ delivery }) => ["first", "gone"].includes(delivery?.packet?.requestId ?? "");
    setup.outbox.send(request("first"));
    setup.outbox.send(request("gone"));
    setup.outbox.send(request("wanted"));
    await advance(50);
    setup.outbox.forget("gone");
    setup.lose = () => false;
    await advance(300);
    check(setup.inbox.packets.map((packet) => packet.requestId).join() === "first,wanted", "a forgotten one does not hold up the rest");
    setup.down = true;
    setup.text("late");
    check(setup.outbox.stop().length === 1, "stop() returns what was not confirmed");
    const before = setup.sent.length;
    await advance(1000);
    check(setup.sent.length === before, "and sends nothing more");
  }

  console.log("[8] a large message comes out whole on a bad network");
  {
    const setup = await Setup.open();
    let state = 7;
    const chance = (percent: number) => (state = (state * 48271) % 2147483647) % 100 < percent;
    const large = new Uint8Array(200_000).map((_, i) => i * 7);
    setup.lose = () => chance(30);
    const before = setup.sent.length;
    setup.outbox.send(ipcPackets(large));
    check(setup.sent.length - before === 2, "few parts at first, so the gamepad does not wait behind them");
    setup.text("after");
    await advance(60_000);
    const body = new Uint8Array(large.length);
    setup.inbox.packets.forEach(({ stream }) => stream?.chunk && body.set(stream.chunk.data, stream.chunk.offset));
    check(body.every((byte, i) => byte === large[i]), "every byte");
    check(setup.inbox.texts().at(-1) === "after", "and the next message after it");
    check(setup.sent.every((packet) => Packet.encode(packet).finish().length < 1150), "a network packet each");
    for (let i = 0; i < 1000; i++) {
      setup.text(`R${i};`);
      if (i % 5 === 0) {
        await advance(20);
      }
    }
    await advance(30_000);
    const texts = setup.inbox.texts().filter((text) => text.startsWith("R"));
    check(texts.join("") === Array.from({ length: 1000 }, (_, i) => `R${i};`).join(""), "1000 messages with 30% loss: each once, in order");
  }
  await flush();
}

run(main);
