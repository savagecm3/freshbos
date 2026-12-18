#!/usr/bin/env node
/**
 * Fills a FRESH Freshbos install with fictional demo data, for screenshots, demos and trying the app.
 * Everything goes through the public HTTP API (first-run setup, then the normal endpoints), exactly
 * like the web app; nothing writes to the database directly.
 *
 *   pnpm run seed:demo http://localhost:5173
 *   SEED_DEMO_PASSWORD=choose-a-password pnpm run seed:demo http://localhost:5173
 *
 * It refuses to run unless the install still needs first-run setup, so it never mixes demo data
 * into real books. Start from an empty database, e.g.
 *   FRESHBOS_PERSIST_DIR=/tmp/fb-demo pnpm run dev
 *
 * All names, companies and addresses are made up; emails use the reserved example.com domain.
 */
const base = (process.argv[2] ?? process.env.SEED_BASE_URL ?? "http://localhost:5173").replace(
  /\/$/,
  "",
);
const origin = new URL(base).origin;
const ownerEmail = process.env.SEED_DEMO_EMAIL ?? "demo@example.com";
const password = process.env.SEED_DEMO_PASSWORD ?? `demo-${crypto.randomUUID().slice(0, 8)}`;
const setupCode = process.env.SETUP_TOKEN ?? process.env.SEED_SETUP_CODE;
let cookie = "";

async function api(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      // The API's CSRF check wants a matching Origin on writes, like a browser sends.
      ...(method !== "GET" ? { Origin: origin } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const pair = c.split(";")[0];
    if (pair.startsWith("freshbos_session=")) cookie = pair.endsWith("=") ? "" : pair;
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  if (res.status >= 400) {
    throw new Error(`${method} ${path} failed with ${res.status}: ${text.slice(0, 500)}`);
  }
  return json;
}

const create = async (resource, body) =>
  (await api("POST", `/api/resources/${resource}`, body)).data;

// Dates relative to today in the demo business's timezone (set up below), so the demo always looks
// current and nothing lands on tomorrow when UTC has already rolled over.
const TIMEZONE = "America/New_York";
const todayIso = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());
const now = new Date(`${todayIso}T12:00:00Z`);
function day(monthsAgo, dayOfMonth) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, 1));
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(dayOfMonth, last));
  return d.toISOString().slice(0, 10);
}
function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const clampToToday = (iso) => (iso > todayIso ? todayIso : iso);

console.log(`Seeding demo data into ${base}\n`);

// 1. Refuse to touch an install that is already set up.
const status = await api("GET", "/api/setup/status");
if (status?.needsSetup !== true) {
  console.error(
    "✗ This install is already set up. The demo seed only runs on a fresh, empty install.",
  );
  console.error("  Start one with: FRESHBOS_PERSIST_DIR=/tmp/fb-demo pnpm run dev");
  process.exit(1);
}
if (status.setupCodeRequired && !setupCode) {
  console.error(
    "✗ This install asks for a setup code. Set SETUP_TOKEN (or SEED_SETUP_CODE) and run again.",
  );
  process.exit(1);
}

// 2. First-run setup: the business and the owner.
await api("POST", "/api/setup", {
  ...(setupCode ? { setupCode } : {}),
  business: {
    name: "Acme Studio",
    country: "US",
    currency: "USD",
    timezone: TIMEZONE,
    locale: "en-US",
    address1: "100 Example Avenue, Suite 4",
    city: "Springfield",
    province: "Oregon",
    postalCode: "97000",
    phone: "555-0100",
    email: "hello@example.com",
  },
  owner: { firstName: "Alex", lastName: "Rivera", email: ownerEmail, password },
});
console.log('✓ business "Acme Studio" and owner account');

// 3. Taxes, items and services.
const salesTax = await create("taxes", { name: "Sales Tax", amount: "8.5" });
await create("taxes", { name: "Reduced Rate", amount: "5" });
const items = {
  design: await create("items", {
    name: "Design",
    description: "UI and visual design, per hour",
    unitCost: 120,
    tax1: salesTax.sourceId,
  }),
  dev: await create("items", {
    name: "Development",
    description: "Web development, per hour",
    unitCost: 140,
    tax1: salesTax.sourceId,
  }),
  strategy: await create("items", {
    name: "Strategy workshop",
    description: "Half-day discovery workshop",
    unitCost: 1200,
  }),
  hosting: await create("items", {
    name: "Hosting & maintenance",
    description: "Monthly care plan",
    unitCost: 250,
  }),
  photo: await create("items", {
    name: "Product photography",
    description: "Per shoot day",
    unitCost: 900,
  }),
};
const services = {
  design: await create("services", { name: "Design", rate: 120 }),
  dev: await create("services", { name: "Development", rate: 140 }),
  meetings: await create("services", { name: "Meetings", rate: 100 }),
};
console.log("✓ 2 taxes, 5 items, 3 services");

// 4. Clients.
const clientSpecs = [
  {
    organization: "Globex Corporation",
    firstName: "Marcus",
    lastName: "Reid",
    email: "marcus@example.com",
    city: "Springfield",
  },
  {
    organization: "Initech",
    firstName: "Priya",
    lastName: "Shah",
    email: "priya@example.com",
    city: "Austin",
  },
  {
    organization: "Umbrella Labs",
    firstName: "Elena",
    lastName: "Ruiz",
    email: "elena@example.com",
    city: "Denver",
  },
  {
    organization: "Kettle & Leaf Tea Co.",
    firstName: "Tom",
    lastName: "Okafor",
    email: "tom@example.com",
    city: "Seattle",
  },
  {
    organization: "Northwind Cycles",
    firstName: "Nina",
    lastName: "Berg",
    email: "nina@example.com",
    city: "Boulder",
  },
  {
    organization: "Hooli Health",
    firstName: "Sam",
    lastName: "Patel",
    email: "sam@example.com",
    city: "San Jose",
  },
  {
    organization: "Crumb & Co. Bakery",
    firstName: "Lena",
    lastName: "Fischer",
    email: "lena@example.com",
    city: "Portland",
  },
];
const clients = [];
for (const c of clientSpecs) {
  clients.push(
    await create("clients", {
      ...c,
      street: "1 Example Road",
      province: "",
      country: "United States",
    }),
  );
}
const [globex, initech, umbrella, kettle, northwind, hooli, crumb] = clients;
console.log(`✓ ${clients.length} clients`);

// 5. Invoices across the last eleven months, then payments.
const line = (item, qty, taxed = true) => ({
  name: item.name,
  description: item.description,
  qty,
  unitCost: Number(item.unitCostAmount ?? item.unitCost ?? item.rate ?? 0),
  itemSourceId: item.sourceId,
  ...(taxed ? { taxName1: "Sales Tax", taxPercent1: 8.5 } : {}),
});
// [client, monthsAgo, day, lines, state, notes]
const invoiceSpecs = [
  [globex, 10, 4, [line(items.strategy, 1, false), line(items.design, 18)], "paid"],
  [initech, 9, 19, [line(items.dev, 32)], "paid"],
  [umbrella, 8, 6, [line(items.design, 24), line(items.dev, 12)], "paid"],
  [kettle, 7, 22, [line(items.photo, 2)], "paid"],
  [northwind, 6, 3, [line(items.dev, 40), line(items.hosting, 1, false)], "paid"],
  [hooli, 5, 8, [line(items.strategy, 1, false), line(items.dev, 20)], "paid"],
  [globex, 4, 17, [line(items.design, 10)], "partial"],
  [crumb, 3, 5, [line(items.photo, 1), line(items.design, 6)], "paid"],
  // Issued two months ago, so they are past their 30-day due date whatever today's date is.
  [umbrella, 2, 1, [line(items.dev, 28)], "overdue"],
  [initech, 2, 21, [line(items.hosting, 3, false)], "overdue"],
  [kettle, 0, 2, [line(items.design, 16), line(items.dev, 8)], "sent"],
  [northwind, 0, 9, [line(items.hosting, 1, false), line(items.dev, 6)], "draft"],
];
const invoices = [];
let paymentCount = 0;
for (const [client, monthsAgo, dom, lines, state] of invoiceSpecs) {
  const createDate = clampToToday(day(monthsAgo, dom));
  // Overdue invoices were due 30 days after they were issued; the current "sent" one is due in 30 days.
  const dueDate = addDays(createDate, 30);
  const inv = await create("invoices", {
    clientSourceId: client.sourceId,
    createDate,
    dueDate,
    status: state === "draft" ? "draft" : "sent",
    lines,
    notes: "Thank you for your business!",
    terms: "Payment due within 30 days.",
  });
  invoices.push(inv);
  if (state === "paid" || state === "partial") {
    const total = Number(inv.amount);
    const amount = state === "paid" ? total : Math.round(total * 50) / 100;
    await create("payments", {
      invoiceSourceId: inv.sourceId,
      amount,
      date: clampToToday(addDays(createDate, 12)),
      type: monthsAgo % 2 ? "Bank Transfer" : "Credit Card",
      note: state === "paid" ? "" : "Deposit",
    });
    paymentCount += 1;
  }
}
console.log(
  `✓ ${invoices.length} invoices (draft, sent, overdue, partly paid, paid) and ${paymentCount} payments`,
);

// 6. Estimates: one accepted by the client through the client portal, one sent, one draft.
const estAccepted = await create("estimates", {
  clientSourceId: hooli.sourceId,
  createDate: clampToToday(day(0, 1)),
  status: "sent",
  lines: [line(items.strategy, 1, false), line(items.design, 30), line(items.dev, 60)],
  notes: "Patient portal redesign, phase 1.",
});
const share = await api("GET", `/api/estimates/${estAccepted.sourceId}/share-link`);
await api("POST", `/api/public/estimates/${share.token}/accept`, { signerName: "Sam Patel" });
await create("estimates", {
  clientSourceId: crumb.sourceId,
  createDate: clampToToday(day(0, 6)),
  status: "sent",
  lines: [line(items.photo, 2), line(items.design, 12)],
  notes: "Spring menu photo shoot and print design.",
});
await create("estimates", {
  clientSourceId: globex.sourceId,
  createDate: clampToToday(day(0, 10)),
  status: "draft",
  lines: [line(items.dev, 80), line(items.hosting, 12, false)],
});
console.log("✓ 3 estimates (one accepted by the client)");

// 7. Expenses in the default categories.
const categories = (await api("GET", "/api/resources/expenseCategories")).data;
const cat = (name) => categories.find((c) => c.category === name)?.sourceId;
const expenseSpecs = [
  ["Software & Subscriptions", "Figment Design Tools", 45, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
  ["Software & Subscriptions", "CloudNine Hosting", 89, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
  ["Rent", "Springfield Coworking", 650, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
  ["Telephone & Internet", "Example Fiber", 79.99, [1, 3, 5, 7, 9]],
  ["Equipment", "Gadget Depot", 1899, [8]],
  ["Travel", "Skyway Airlines", 412.6, [6]],
  ["Meals & Entertainment", "The Corner Bistro", 86.4, [2, 5, 0]],
  ["Office Supplies", "Paper & Co.", 64.25, [9, 4, 1]],
  ["Advertising & Marketing", "Pixel Ads", 300, [7, 3, 1]],
  ["Professional Services", "Ledger & Lane CPA", 750, [10, 2]],
];
let expenseCount = 0;
for (const [category, vendor, amount, months] of expenseSpecs) {
  for (const m of months) {
    await create("expenses", {
      categorySourceId: cat(category),
      vendor,
      amount,
      date: clampToToday(day(m, 3 + ((expenseCount * 5) % 24))),
      notes: category === "Travel" ? "Client workshop with Northwind Cycles" : "",
      ...(category === "Travel" ? { clientSourceId: northwind.sourceId } : {}),
    });
    expenseCount += 1;
  }
}
console.log(`✓ ${expenseCount} expenses`);

// 8. A project with time entries.
const project = await create("projects", {
  title: "Website redesign",
  clientSourceId: umbrella.sourceId,
  projectType: "hourly_rate",
  billingMethod: "project_rate",
  rateAmount: 130,
  budget: 120 * 3600, // the hours budget is stored in seconds
  description: "New marketing site and component library.",
  dueDate: day(-2, 15),
});
const notes = [
  "Wireframes",
  "Homepage design",
  "Component library",
  "Client review call",
  "Responsive fixes",
  "CMS integration",
  "QA pass",
];
let entryCount = 0;
for (let daysAgo = 20; daysAgo >= 0; daysAgo -= 1) {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) continue;
  const date = d.toISOString().slice(0, 10);
  const service =
    entryCount % 4 === 3 ? services.meetings : entryCount % 2 ? services.dev : services.design;
  await create("timeEntries", {
    clientSourceId: umbrella.sourceId,
    projectSourceId: project.sourceId,
    serviceSourceId: service.sourceId,
    note: notes[entryCount % notes.length],
    duration: (2 + (entryCount % 4)) * 3600 + (entryCount % 2) * 1800,
    billable: true,
    billed: false,
    isLogged: true,
    startedAt: `${date}T12:00:00`,
  });
  entryCount += 1;
}
console.log(`✓ project "Website redesign" with ${entryCount} time entries`);

// 9. Invite a team member (email may not be configured; the invite link still works).
const invite = await api("POST", "/api/team-members", {
  firstName: "Jordan",
  lastName: "Lee",
  email: "jordan@example.com",
  role: "manager",
});
console.log(
  `✓ invited a team member (${invite.emailSent ? "email sent" : "invite link created; email is not configured"})`,
);

console.log(
  `\nDone. Sign in at ${base}/login with:\n  email:    ${ownerEmail}\n  password: ${password}`,
);
