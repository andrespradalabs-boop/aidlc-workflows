// A stand-in for `claude -p`: prints canned JSON and records how it was called.
// Mode comes from FAKE_MODE; FAKE_DUMP names the file that proves it ran.

import { writeFileSync } from "node:fs";

const dump = process.env.FAKE_DUMP;
const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
if (dump) {
  writeFileSync(
    dump,
    JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), stdin: Buffer.concat(chunks).toString("utf-8") }),
  );
}

const envelope = (inner: unknown) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd: 0.42,
  num_turns: 3,
  session_id: "fake-session",
  structured_output: inner,
});

switch (process.env.FAKE_MODE ?? "approve") {
  case "approve":
    console.log(JSON.stringify(envelope({ verdict: "approve", reasons: ["matches the spec"], risks: ["none seen"] })));
    break;
  case "reject":
    console.log(JSON.stringify(envelope({ verdict: "reject", reasons: ["test weakened"], risks: [] })));
    break;
  case "invalid":
    console.log("this is not json");
    break;
  case "exit1":
    console.log(JSON.stringify(envelope({ verdict: "approve", reasons: [], risks: [] })));
    process.exit(1);
    break;
  case "hang":
    setInterval(() => {}, 1000);
    await new Promise(() => {});
    break;
}
