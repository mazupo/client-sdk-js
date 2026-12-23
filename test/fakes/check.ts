let failures = 0;

export function check(ok: boolean, what: string) {
  console.log((ok ? "  ok   " : "  FAIL ") + what);
  if (!ok) {
    failures++;
  }
}

/** Runs the tests, then exits with 1 if a check failed. */
export function run(main: () => Promise<void>) {
  // Node exits with 0 once nothing is left to wait for: a test stuck on a promise must fail instead.
  process.on("beforeExit", () => {
    console.log("\nstopped before the end: a test waits for something that never comes");
    process.exit(1);
  });
  main().then(() => {
    console.log(failures > 0 ? `\n${failures} check(s) failed` : "\nall checks passed");
    process.exit(failures > 0 ? 1 : 0);
  });
}
