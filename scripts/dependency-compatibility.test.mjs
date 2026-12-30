import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const hostRequire = createRequire(require.resolve("openclaw/plugin-sdk/core"));

describe.each(["htmlparser2", "linkedom"])("development SDK parser dependencies through %s", (parent) => {
  const parentRequire = createRequire(hostRequire.resolve(parent));
  const parserRequire = createRequire(parentRequire.resolve("htmlparser2"));
  const { parseDocument } = parserRequire("htmlparser2");
  const { textContent } = parserRequire("domutils");

  it("extracts text from deeply nested parser nodes without overflowing the stack", () => {
    const depth = 12_000;
    const document = parseDocument(`${"<div>".repeat(depth)}synthetic text${"</div>".repeat(depth)}`);

    expect(textContent(document)).toBe("synthetic text");
  });

  it("preserves entity decoding and excludes comment contents", () => {
    const document = parseDocument("<p>synthetic &amp; text<!-- ignored --><span> tail</span></p>");

    expect(textContent(document)).toBe("synthetic & text tail");
  });
});

it("preserves linkedom document parsing with the overridden parser dependencies", () => {
  const { parseHTML } = hostRequire("linkedom");
  const { document } = parseHTML(
    '<html><body><p data-test="synthetic">synthetic &amp; text<!-- ignored --><span> tail</span></p></body></html>',
  );

  expect(document.querySelector("p").textContent).toBe("synthetic & text tail");
  expect(document.querySelector("p").getAttribute("data-test")).toBe("synthetic");
});
