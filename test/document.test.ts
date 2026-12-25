import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { readWordDocument } from "../server/document.js";

const types = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
const rels = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
const body = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
  <w:p><w:r><w:t>方案设计</w:t></w:r></w:p><w:sectPr/>
</w:body></w:document>`;
const parts: Record<string, string> = {
  "[Content_Types].xml": types,
  "_rels/.rels": rels,
  "word/document.xml": body,
};
function pack(entries: [string, string][], store = false): Buffer {
  const script = `import io, json, sys, zipfile
out = io.BytesIO()
with zipfile.ZipFile(out, 'w', compression=int(sys.argv[1])) as z:
    for name, data in json.load(sys.stdin): z.writestr(name, data)
sys.stdout.buffer.write(out.getvalue())`;
  return execFileSync(
    "/usr/bin/python3",
    ["-I", "-S", "-W", "ignore", "-c", script, store ? "0" : "8"],
    { input: JSON.stringify(entries), env: {}, cwd: "/" },
  );
}
const valid = pack(Object.entries(parts));
function workspace(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "word-attachment-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "workspace");
  mkdirSync(root);
  return { base, root };
}
const safeError = { message: "Cannot read a valid .docx document from this workspace" };

test("returns the exact bytes of a generated WordprocessingML document, including nested Unicode filenames", async (t) => {
  const { root } = workspace(t);
  mkdirSync(join(root, "交付"));
  for (const [name, bytes] of [
    ["设计 文档.docx", valid],
    ["uncompressed.docx", pack(Object.entries(parts), true)],
  ] as const) {
    writeFileSync(join(root, "交付", name), bytes);
    assert.deepEqual(await readWordDocument(root, `交付/${name}`), bytes);
  }
});

test("accepts an actual document exactly at the 30 MiB boundary", async (t) => {
  const { root } = workspace(t);
  const limit = 30 * 1024 * 1024;
  const padding = limit - pack(Object.entries(parts), true).length;
  const script = `import json, sys, zipfile
parts = json.load(sys.stdin)
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_STORED) as z:
    for name, text in parts.items():
        z.writestr(name, text + (' ' * int(sys.argv[2]) if name == 'word/document.xml' else ''))`;
  execFileSync(
    "/usr/bin/python3",
    ["-I", "-S", "-c", script, join(root, "limit.docx"), String(padding)],
    { input: JSON.stringify(parts), env: {}, cwd: "/" },
  );
  assert.equal((await readWordDocument(root, "limit.docx")).length, limit);
});

test("rejects aliases, hidden paths, traversal, patterns, links and special or oversized files without leaking paths", async (t) => {
  const { base, root } = workspace(t);
  writeFileSync(join(root, "ok.docx"), valid);
  writeFileSync(join(base, "secret.docx"), valid);
  symlinkSync(base, join(root, "linked"));
  symlinkSync(join(base, "secret.docx"), join(root, "link.docx"));
  linkSync(join(base, "secret.docx"), join(root, "hard.docx"));
  symlinkSync(root, join(base, "alias"));
  mkdirSync(join(root, ".cache"));
  writeFileSync(join(root, ".cache", "a.docx"), valid);
  for (const name of [
    ".secret.docx",
    "star*.docx",
    "set[1].docx",
    "no.docm",
    "other.zip",
    "a\\b.docx",
  ])
    writeFileSync(join(root, name), valid);
  writeFileSync(join(root, "empty.docx"), "");
  writeFileSync(join(root, "large.docx"), "");
  truncateSync(join(root, "large.docx"), 30 * 1024 * 1024 + 1);
  mkdirSync(join(root, "folder.docx"));
  execFileSync("mkfifo", [join(root, "pipe.docx")]);
  for (const path of [
    join(base, "secret.docx"),
    "../secret.docx",
    "./ok.docx",
    ".cache/a.docx",
    ".secret.docx",
    "star*.docx",
    "set[1].docx",
    "no.docm",
    "other.zip",
    "a\\b.docx",
    "linked/secret.docx",
    "link.docx",
    "hard.docx",
    "empty.docx",
    "large.docx",
    "folder.docx",
    "pipe.docx",
    "missing.docx",
  ]) {
    await assert.rejects(readWordDocument(root, path), safeError, path);
  }
  await assert.rejects(readWordDocument(join(base, "alias"), "ok.docx"), safeError);
});

test("rejects spoofed or ambiguous ZIPs, macro declarations and invalid or oversized package metadata", async (t) => {
  const { root } = workspace(t);
  const make = (change: Record<string, string>) => pack(Object.entries({ ...parts, ...change }));
  const mismatch = Buffer.from(valid);
  mismatch[mismatch.indexOf("[Content_Types].xml")] = 0x41; // local header only
  const badCRC = Buffer.from(valid);
  const catalog = badCRC.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  badCRC.writeUInt32LE(0, 14);
  badCRC.writeUInt32LE(0, catalog + 16);
  const cases = [
    Buffer.from("PK\x03\x04fake file"),
    valid.subarray(0, -6),
    Buffer.concat([valid, Buffer.from("extra")]),
    mismatch,
    badCRC,
    pack([["not-word.txt", "text"]]),
    pack(Object.entries(parts).filter(([n]) => n !== "word/document.xml")),
    make({ "word/document.xml": "" }),
    make({ "../word/surprise.xml": body }),
    make({ "WORD/DOCUMENT.XML": body }),
    pack([...Object.entries(parts), ["word/document.xml", body]]),
    make({ "word/vbaProject.bin": "macro" }),
    make({
      "[Content_Types].xml": types.replace(
        "openxmlformats-officedocument.wordprocessingml.document.main",
        "ms-word.document.macroEnabled.main",
      ),
    }),
    make({
      "[Content_Types].xml": types.replace(
        "</Types>",
        '<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>',
      ),
    }),
    make({
      "[Content_Types].xml": types.replace("<Types ", '<!DOCTYPE Types [<!ENTITY x "y">]><Types '),
    }),
    make({ "[Content_Types].xml": types + " ".repeat(1024 * 1024) }),
    make({ "_rels/.rels": "<broken" }),
    make({ "_rels/.rels": rels.replace("Target=", 'TargetMode="External" Target=') }),
    make({ "_rels/.rels": rels.replace('Target="word/document.xml"', 'Target="other.xml"') }),
    make({
      "word/_rels/document.xml.rels": rels.replace(
        'relationships/officeDocument"',
        'relationships/vbaProject"',
      ),
    }),
  ];
  for (const [i, bytes] of cases.entries()) {
    writeFileSync(join(root, "suspect.docx"), bytes);
    await assert.rejects(readWordDocument(root, "suspect.docx"), safeError, `case ${i}`);
  }
});

test("a concurrent parent-directory swap cannot substitute an outside document", async (t) => {
  const { root, base } = workspace(t);
  const docs = join(root, "docs"),
    parked = join(root, "parked"),
    outside = join(base, "outside");
  mkdirSync(docs);
  mkdirSync(outside);
  writeFileSync(join(docs, "design.docx"), valid);
  writeFileSync(
    join(outside, "design.docx"),
    pack(Object.entries({ ...parts, "word/document.xml": body.replace("方案设计", "private") })),
  );
  let stop = false;
  const swapping = (async () => {
    while (!stop) {
      renameSync(docs, parked);
      symlinkSync(outside, docs);
      await setImmediate();
      unlinkSync(docs);
      renameSync(parked, docs);
      await setImmediate();
    }
  })();
  try {
    for (let i = 0; i < 10; i++) {
      const bytes = await readWordDocument(root, "docs/design.docx").catch((error) => {
        assert.equal(error.message, safeError.message);
        return null;
      });
      if (bytes) assert.deepEqual(bytes, valid);
    }
  } finally {
    stop = true;
    await swapping;
  }
});

test("new outbound types retain snapshot boundaries and Word-only validation", async (t) => {
  const { readTaskFile } = await import("../server/document.js");
  const { root } = workspace(t);
  const xlsx = pack([
    [
      "[Content_Types].xml",
      types
        .replace("word/document", "xl/workbook")
        .replace("wordprocessingml.document", "spreadsheetml.sheet"),
    ],
    ["_rels/.rels", rels.replace("word/document", "xl/workbook")],
    ["xl/workbook.xml", "<workbook/>"],
  ]);
  for (const [name, data] of [
    ["report.xlsx", xlsx],
    ["report.md", Buffer.from("# 结论")],
    ["report.pdf", Buffer.from("%PDF-1.4\n%%EOF")],
  ] as const) {
    writeFileSync(join(root, name), data);
    assert.deepEqual(await readTaskFile(root, name), data);
    await assert.rejects(readWordDocument(root, name));
  }
  symlinkSync(join(root, "report.md"), join(root, "link.md"));
  writeFileSync(join(root, "bad.pdf"), "fake");
  writeFileSync(join(root, "bad.xlsx"), valid);
  for (const name of ["link.md", "bad.pdf", "bad.xlsx"])
    await assert.rejects(readTaskFile(root, name));
});
