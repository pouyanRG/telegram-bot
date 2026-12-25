import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";

let input;
try {
  input = await readFile("out/results.json");
} catch (error) {
  if (error?.code === "ENOENT") process.exit(0);
  throw error;
}

const encoded = gzipSync(input).toString("base64");
const chunks = encoded.match(/[\s\S]{1,60000}/g) ?? [];
if (!chunks.length) throw new Error("empty benchmark result");

for (const [index, text] of chunks.entries()) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/check-runs`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({
      name: `bench-${process.env.BENCH_NAME}-part-${String(index).padStart(2, "0")}`,
      head_sha: process.env.GITHUB_SHA,
      status: "completed",
      conclusion: "neutral",
      output: { title: "results.json.gz (base64)", summary: "data chunk", text },
    }),
  });
  if (!response.ok) throw new Error(`check-run ${index}: ${response.status} ${await response.text()}`);
}
