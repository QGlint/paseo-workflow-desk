import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";

const [destination, result] = process.argv.slice(2);
if (!destination || !isAbsolute(destination) || !/^[a-f0-9-]{36}\.json$/i.test(basename(destination)) || !result) {
  throw new Error("Usage: node examples/submit-receipt.mjs ABSOLUTE_RECEIPT_DESTINATION RESULT.json");
}
const receipt = JSON.parse(await readFile(result, "utf8"));
if (!["pass", "fail", "unknown"].includes(receipt.gate) || typeof receipt.summary !== "string"
  || !(receipt.exitCode === null || Number.isInteger(receipt.exitCode))) {
  throw new Error("Expected exitCode, gate and summary in the result JSON.");
}
const temporary = destination + "." + randomUUID() + ".tmp";
try {
  await writeFile(temporary, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
  await rename(temporary, destination);
} finally {
  await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
}
