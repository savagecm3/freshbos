// Proposals: rich-text sections with images (FreshBooks parity,
// https://support.freshbooks.com/hc/en-us/articles/115013162648). Sections are sanitised on the
// server, images refer to stored files, the share page serves only the images the sections show,
// and the PDF embeds them.
import { afterEach, describe, expect, it } from "vite-plus/test";
import { files } from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

function crc32(bytes: Uint8Array): number {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
/** A real 3×2 RGB PNG. */
async function tinyPng(): Promise<Uint8Array> {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, 3);
  v.setUint32(4, 2);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = new Uint8Array([
    0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 10, 20, 30, 40, 50, 60, 70, 80, 90,
  ]);
  const idat = new Uint8Array(
    await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  );
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function storeImage(sourceId: string, bytes: Uint8Array) {
  await t!.storage.put(`uploads/${sourceId}`, bytes, "image/png");
  t!.db
    .insert(files)
    .values({
      sourceId,
      originalFilename: `${sourceId}.png`,
      localPath: `uploads/${sourceId}`,
      mediaType: "image/png",
      storageStatus: "stored",
      rawJson: {},
    })
    .run();
}

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const png = await tinyPng();
  await storeImage("img-shown", png);
  await storeImage("img-other", png);
  return t;
}

const SECTIONS = [
  {
    id: "s1",
    title: "Scope",
    type: "scope",
    content:
      '<h2>Plan</h2><p onclick="alert(1)">We <strong>build</strong> it.<script>alert(1)</script></p>' +
      '<ul><li>Design</li><li>Build</li></ul><a href="javascript:alert(1)">bad</a>' +
      '<img data-file-id="img-shown" alt="Mockup" src="https://evil.example/x.png">' +
      '<img data-file-id="no-such-file" alt="gone">',
  },
  { id: "s2", title: "Timeline", type: "timeline", content: "Week 1\nWeek 2" },
];

const CLEAN_SCOPE =
  "<h2>Plan</h2><p>We <strong>build</strong> it.</p><ul><li>Design</li><li>Build</li></ul>bad" +
  '<img data-file-id="img-shown" alt="Mockup">';

async function createProposal() {
  const res = await t!.request("POST", "/api/resources/estimates", {
    documentType: "proposal",
    rich_proposal: true,
    proposalSections: SECTIONS,
    lines: [{ name: "Website", qty: 1, unitCost: 100 }],
  });
  expect(res.status).toBe(201);
  return res.json.data.sourceId as string;
}

describe("proposal sections", () => {
  it("are sanitised and stored on create and update", async () => {
    await setup();
    const id = await createProposal();
    const got = (await t!.request("GET", `/api/resources/estimates/${id}`)).json.data;
    expect(got.isProposal).toBe(true);
    expect(got.rawJson.documentType).toBe("proposal");
    expect(got.rawJson.proposalSections).toEqual([
      { id: "s1", title: "Scope", type: "scope", content: CLEAN_SCOPE },
      { id: "s2", title: "Timeline", type: "timeline", content: "<p>Week 1<br>Week 2</p>" },
    ]);
    expect(got.proposalSectionsJson).toEqual(got.rawJson.proposalSections);

    const upd = await t!.request("PUT", `/api/resources/estimates/${id}`, {
      proposalSections: [{ id: "s3", title: "Terms", content: "<p style='x'>Net <em>30</em></p>" }],
    });
    expect(upd.status).toBe(200);
    const after = (await t!.request("GET", `/api/resources/estimates/${id}`)).json.data;
    expect(after.rawJson.proposalSections).toEqual([
      { id: "s3", title: "Terms", type: "custom", content: "<p>Net <em>30</em></p>" },
    ]);
    // An update that doesn't mention sections keeps them.
    await t!.request("PUT", `/api/resources/estimates/${id}`, { notes: "Thanks" });
    expect(
      (await t!.request("GET", `/api/resources/estimates/${id}`)).json.data.rawJson
        .proposalSections,
    ).toHaveLength(1);
  });

  it("serve only the images the sections show on the share page", async () => {
    await setup();
    const id = await createProposal();
    const share = await t!.request("GET", `/api/estimates/${id}/share-link`);
    expect(share.status).toBe(200);
    const token = share.json.token as string;

    const page = (await t!.request("GET", `/api/public/estimates/${token}`)).json.data;
    expect(page.estimate.proposalSections[0].content).toBe(CLEAN_SCOPE);

    const img = await t!.app.request(
      `https://books.example.com/api/public/estimates/${token}/images/img-shown`,
    );
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toContain("image/png");

    for (const other of ["img-other", "no-such-file"]) {
      const res = await t!.app.request(
        `https://books.example.com/api/public/estimates/${token}/images/${other}`,
      );
      expect(res.status).toBe(404);
    }
    const badToken = await t!.app.request(
      "https://books.example.com/api/public/estimates/not-a-token/images/img-shown",
    );
    expect(badToken.status).toBe(404);
  });

  it("render in the PDF, with the image embedded", async () => {
    await setup();
    const id = await createProposal();
    const res = await t!.app.request(
      `https://books.example.com/api/estimates/${id}/pdf?download=1`,
      {
        headers: { Cookie: t!.getCookie() },
      },
    );
    expect(res.status).toBe(200);
    const pdf = Buffer.from(await res.arrayBuffer()).toString("latin1");
    expect(pdf).toContain("/Subtype /Image");
    expect(pdf).toContain("/Width 3 /Height 2");

    const share = await t!.request("GET", `/api/estimates/${id}/share-link`);
    const pub = await t!.app.request(
      `https://books.example.com/api/public/estimates/${share.json.token}/pdf`,
    );
    expect(Buffer.from(await pub.arrayBuffer()).toString("latin1")).toContain("/Width 3 /Height 2");

    const html = await (
      await t!.app.request(`https://books.example.com/api/estimates/${id}/pdf`, {
        headers: { Cookie: t!.getCookie() },
      })
    ).text();
    expect(html).toContain('<img src="/api/files/img-shown/content" data-file-id="img-shown"');
    expect(html).toContain("<li>Design</li>");
    expect(html).not.toContain("alert(1)");
  });
});
