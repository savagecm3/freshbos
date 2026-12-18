import { describe, expect, it } from "vite-plus/test";
import {
  normalizeProposalSections,
  proposalSectionFileIds,
  richTextBlocks,
  richTextFileIds,
  richTextToPlain,
  sanitizeRichText,
} from "./rich-text";

describe("sanitizeRichText", () => {
  it("keeps the allowed formatting", () => {
    const html =
      "<h2>Scope</h2><p>We <strong>build</strong> it, <em>fast</em>, <u>well</u> and <s>cheap</s>.</p>" +
      "<ul><li>One</li><li>Two</li></ul><ol><li>First</li></ol><blockquote><p>Quote</p></blockquote>";
    expect(sanitizeRichText(html)).toBe(html);
  });

  it("maps equivalent tags", () => {
    expect(sanitizeRichText("<b>x</b><i>y</i><h1>T</h1><h4>t</h4><div>line</div>")).toBe(
      "<strong>x</strong><em>y</em><h2>T</h2><h3>t</h3><p>line</p>",
    );
  });

  it("turns plain text into paragraphs and escapes it", () => {
    expect(sanitizeRichText("Build the <thing>\nnext line\n\nSecond & last")).toBe(
      "<p>Build the &lt;thing&gt;<br>next line</p><p>Second &amp; last</p>",
    );
  });

  it.each([
    ["<script>alert(1)</script><p>ok</p>", "<p>ok</p>"],
    ["<SCRIPT SRC=//evil.example/x.js></SCRIPT>", ""],
    ["<style>p{color:red}</style>text", "text"],
    ['<p onclick="alert(1)" style="x">hi</p>', "<p>hi</p>"],
    ['<img src="x" onerror="alert(1)">', ""],
    ['<img src="https://evil.example/t.png" data-file-id="42">', '<img data-file-id="42" alt="">'],
    [
      '<img data-file-id="42" onerror="alert(1)" alt="a&quot;b">',
      '<img data-file-id="42" alt="a&quot;b">',
    ],
    [String.raw`<img data-file-id="x\" onerror=\"1">`, ""],
    ['<a href="javascript:alert(1)">x</a>', "x"],
    ['<a href="JaVaScRiPt:alert(1)">x</a>', "x"],
    ['<a href="java\tscript:alert(1)">x</a>', "x"],
    ['<a href="&#106;avascript:alert(1)">x</a>', "x"],
    ['<a href="data:text/html,<script>alert(1)</script>">x</a>', "x"],
    ['<a href="vbscript:x">x</a>', "x"],
    [
      '<a href="https://example.com/?a=1&amp;b=2" onclick="x">site</a>',
      '<a href="https://example.com/?a=1&amp;b=2" rel="noopener noreferrer" target="_blank">site</a>',
    ],
    [
      '<a href="mailto:jane@example.com">mail</a>',
      '<a href="mailto:jane@example.com" rel="noopener noreferrer" target="_blank">mail</a>',
    ],
    ["<iframe src=//evil.example></iframe>after", "after"],
    ["<svg><script>alert(1)</script></svg>", ""],
    ["<svg onload=alert(1)>", ""],
    ["<math><mi xlink:href=javascript:alert(1)>x</mi></math>", ""],
    ["<!-- <script>alert(1)</script> -->ok", "ok"],
    ["<![CDATA[<script>alert(1)</script>]]>", "alert(1)]]&gt;"],
    ["<scr<script>ipt>alert(1)</script>", "ipt&gt;alert(1)"],
    ["<p>unclosed <strong>bold", "<p>unclosed <strong>bold</strong></p>"],
    ["</p></strong>stray", "stray"],
    ["<form action=x><input name=a><button>Go</button></form>", "Go"],
    ['<p title="<script>">x</p>', "<p>x</p>"],
    ["<object data=x></object><embed src=x>", ""],
    ["<meta http-equiv=refresh content=0;url=x>", ""],
    ["<base href=//evil.example>", ""],
    ["a < b and c > d <p>x</p>", "a &lt; b and c &gt; d <p>x</p>"],
    ["<p>\u0000x</p>", "<p>x</p>"],
  ])("sanitises %s", (input, expected) => {
    expect(sanitizeRichText(input)).toBe(expected);
  });

  it("does not nest links or paragraphs", () => {
    expect(
      sanitizeRichText('<a href="https://a.example">a<a href="https://b.example">b</a></a>'),
    ).toBe(
      '<a href="https://a.example" rel="noopener noreferrer" target="_blank">a</a><a href="https://b.example" rel="noopener noreferrer" target="_blank">b</a>',
    );
    expect(sanitizeRichText("<p>one<p>two")).toBe("<p>one</p><p>two</p>");
  });

  it("is idempotent", () => {
    const once = sanitizeRichText(
      '<p>x <a href="https://example.com">y</a> <img data-file-id="7" alt="pic"></p><ul><li>z</li></ul>',
    );
    expect(sanitizeRichText(once)).toBe(once);
  });

  it("drops images whose file isn't allowed, and adds src when rendering", () => {
    const html = '<img data-file-id="1" alt="a"><img data-file-id="2" alt="b">';
    expect(sanitizeRichText(html, { allowFileId: (id) => id === "2" })).toBe(
      '<img data-file-id="2" alt="b">',
    );
    expect(
      sanitizeRichText(html, { imageSrc: (id) => (id === "1" ? `/img/${id}?a=1&b=2` : null) }),
    ).toBe('<img src="/img/1?a=1&amp;b=2" data-file-id="1" alt="a">');
  });

  it("caps the length and returns '' for non-strings", () => {
    expect(sanitizeRichText("x".repeat(200_000)).length).toBeLessThan(100_100);
    expect(sanitizeRichText(null)).toBe("");
    expect(sanitizeRichText({ a: 1 })).toBe("");
  });
});

describe("rich text helpers", () => {
  it("lists referenced files", () => {
    expect(
      richTextFileIds('<p><img data-file-id="a1" alt=""></p><img data-file-id="b2" alt="">'),
    ).toEqual(["a1", "b2"]);
  });

  it("splits into blocks for the PDF", () => {
    expect(
      richTextBlocks(
        '<h2>Plan</h2><p>Do <strong>it</strong><br>now</p><ol><li>A</li><li>B</li></ol><ul><li>C</li></ul><img data-file-id="9" alt="Mock"><blockquote><p>Q</p></blockquote>',
      ),
    ).toEqual([
      { kind: "heading", text: "Plan" },
      { kind: "paragraph", text: "Do it\nnow" },
      { kind: "listItem", text: "A", marker: "1.", depth: 0 },
      { kind: "listItem", text: "B", marker: "2.", depth: 0 },
      { kind: "listItem", text: "C", marker: "•", depth: 0 },
      { kind: "image", fileId: "9", alt: "Mock" },
      { kind: "quote", text: "Q" },
    ]);
    expect(richTextToPlain("<p>a &amp; b</p><ul><li>c</li></ul>")).toBe("a & b\n\n• c");
  });

  it("normalises proposal sections from any shape", () => {
    expect(
      normalizeProposalSections([
        { id: "s1<x>", title: "Scope", type: "scope", content: "<p onclick=x>Hi</p>" },
        { title: "", content: "" },
      ]),
    ).toEqual([{ id: "s1x", title: "Scope", type: "scope", content: "<p>Hi</p>" }]);
    expect(normalizeProposalSections({ overview: "Plain\ntext" })).toEqual([
      { id: "sec-overview", title: "Overview", type: "overview", content: "<p>Plain<br>text</p>" },
    ]);
    expect(normalizeProposalSections("not json")).toEqual([]);
    expect(
      proposalSectionFileIds([{ title: "T", content: '<img data-file-id="5" alt="">' }]),
    ).toEqual(["5"]);
  });
});
