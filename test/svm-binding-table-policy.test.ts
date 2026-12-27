/**
 * ADR 0026 §g — the binding-table crate reads a file under svm/.
 * The always-on job compares that file with the ADR, tails included, both ways.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADR = path.join(ROOT, "docs/adr/0026-svm-account-loading.md");
const TABLE = path.join(ROOT, "svm/crates/kargain-binding-table/adr-0026-g.txt");

export function bindingTableSection(adr: string): string {
  const start = adr.indexOf("### g. Binding table");
  const end = adr.indexOf("### h. Measurements");
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("ADR 0026 §g bounds missing");
  }
  return `${adr.slice(start, end).trimEnd()}\n`;
}

function lines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").split("\n");
}

describe("svm binding table matches ADR 0026 §g", () => {
  it("crate file and ADR section agree in both directions, tails included", () => {
    const adr = bindingTableSection(fs.readFileSync(ADR, "utf8"));
    const table = fs.readFileSync(TABLE, "utf8").replace(/\r\n/g, "\n");
    const adrLines = lines(adr);
    const tableLines = lines(table.endsWith("\n") ? table : `${table}\n`);
    const missingFromTable = adrLines.filter((line, i) => tableLines[i] !== line);
    const extraInTable = tableLines.filter((line, i) => adrLines[i] !== line);
    assert.equal(
      missingFromTable.length + extraInTable.length,
      0,
      `binding table differs from ADR 0026 §g\nADR: ${missingFromTable.slice(0, 8).join(" | ")}\nfile: ${extraInTable.slice(0, 8).join(" | ")}`,
    );
    assert.equal(table, adr);
    assert.match(table, /#### Named tails/);
    assert.match(table, /T-send/);
    assert.match(table, /T-clear/);
  });

  it("plant: a changed tail row is red, then the matching file is green", () => {
    const adr = bindingTableSection(fs.readFileSync(ADR, "utf8"));
    const table = fs.readFileSync(TABLE, "utf8").replace(/\r\n/g, "\n");
    const planted = adr.replace(
      "| send_library | send-library program of this OApp | endpoint proves | foreign |",
      "| send_library | planted | endpoint proves | foreign |",
    );
    assert.notEqual(planted, adr);
    assert.notEqual(table, planted);
    assert.equal(table, adr);
  });
});
