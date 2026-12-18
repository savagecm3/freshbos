import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { CameraCaptureButton } from "../components/camera-capture";
import { FileText, Paperclip, Plus, Trash2, Upload, UserPlus } from "lucide-react";
import {
  apiGet,
  apiSend,
  clientNameMap,
  emailGreetingName,
  useCreateResource,
  useResource,
  useResourceList,
  useUpdateResource,
} from "../lib/api";
import type { ClientRow, EstimateRow, ExpenseRow, GenericRow, InvoiceRow, Raw } from "../lib/api";
import {
  PaperDocumentEditor,
  SendEmailModal as FbSendEmailModal,
  assertEmailDelivered,
} from "../components/kit";
import type {
  CatalogItemOption,
  PaperClientInfo,
  PaperDocumentData,
  PaperLineItem,
  PaperProposalSection,
  PaperTaxBreakdown,
  TaxOption,
} from "../components/kit";
import { Field, FormShell, Modal, TextField } from "../components/form-bits";
import { Combobox, DatePicker, MoneyInput, Select, Toggle } from "../components/inputs";
import type { Option } from "../components/inputs";
import { Loading } from "../components/ui";
import { useToast } from "../components/toast";
import { useCanRequest } from "../lib/can";
import { useCurrentUser } from "./ops/shared";
import { BILLING_METHODS, normalizeBillingMethod } from "../../shared/time-rates";
import { defaultCurrency, defaultLocale, money } from "../lib/format";
import { computeDocumentTotals } from "./documents/totals";
import { formatUnitCost } from "../../shared/money";
import { compoundTaxLookup, taxesOnAmountMinor } from "../../shared/document-math";
import { useBusinessProfile, useToday } from "../lib/business";
import { currencyOptions, languageOptions } from "./documents/locale";
import { normalizeDocumentLanguage } from "../../shared/document-i18n";
import { NotFoundState, errorMessage } from "./documents/states";
import { applyCreditsToInvoice, availableCredits } from "../lib/credits";
import { creditRemainingCents } from "./ops/clients";
import { fileContentUrl, safeReceiptUrl, uploadReceipt } from "./documents/receipt";
import { documentStyle, lineTaxPercent } from "./documents/line-taxes";
import { addMoney } from "../../shared/business";
import { fromMinor, toMinor } from "../../shared/business";
import { parseLocalizedAmount } from "../../shared/money";
import {
  defaultLateFee,
  isLateFeeLine,
  normalizeLateFee,
  normalizeReminders,
  normalizeRemindersSettings,
} from "../../shared/late-payments";
import type { LateFee, LateReminder } from "../../shared/late-payments";
import { invoicePaymentSchedule } from "../../shared/payment-schedule";
import {
  LateFeeEditor,
  ReminderRowsEditor,
  reminderSlots,
  summarizeLateFee,
  summarizeReminders,
} from "../components/late-payments";
import { DocumentAttachments, useDocumentAttachments } from "./documents/attachments";
import {
  emptySchedule,
  RecurringScheduleFields,
  scheduleFromTemplate,
  schedulePayload,
  scheduleProblem,
  templateFromExpensePayload,
  useCreateRecurringExpense,
  useRecurringExpense,
  useUpdateRecurringExpense,
} from "./recurring-schedule";
import type { ScheduleValues } from "./recurring-schedule";

/** An amount as typed in the business locale ("1,250.50") as a number, or null when it isn't one. */
function typedAmount(value: string | number | null | undefined): number | null {
  const parsed = parseLocalizedAmount(value ?? "", defaultLocale());
  if (parsed === null) return null;
  const n = Number(parsed);
  return Number.isFinite(n) ? n : null;
}

/** Thrown by a form's own checks: shown as the message itself, not as "Couldn't save: …". */
class FormProblem extends Error {}

/** Every ISO 4217 currency the runtime knows ("EUR — Euro"). */
export const CURRENCIES: Option[] = currencyOptions();

export function amt(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === "object") {
    const obj = v as { amount?: unknown; value?: unknown };
    if (obj.amount !== undefined) return amt(obj.amount);
    if (obj.value !== undefined) return amt(obj.value);
    return 0;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// ---------- Shared Data Mappers for Paper Documents ----------

export function mapClientRowToPaperClient(
  clientRow?: ClientRow | null,
  docRaw?: Raw,
): PaperClientInfo | undefined {
  const cRaw = (clientRow?.rawJson ?? {}) as Raw;
  const embeddedClient = (
    docRaw?.client && typeof docRaw.client === "object" ? (docRaw.client as Raw) : {}
  ) as Raw;

  const id =
    clientRow?.sourceId ??
    (docRaw?.clientSourceId ? String(docRaw.clientSourceId) : undefined) ??
    (docRaw?.customerid ? String(docRaw.customerid) : undefined);

  const organization =
    clientRow?.organization ||
    (docRaw?.current_organization as string) ||
    (docRaw?.organization as string) ||
    (embeddedClient.organization as string) ||
    (cRaw.organization as string) ||
    undefined;

  const first =
    clientRow?.firstName ||
    (docRaw?.fname as string) ||
    (embeddedClient.fname as string) ||
    (cRaw.fname as string) ||
    "";
  const last =
    clientRow?.lastName ||
    (docRaw?.lname as string) ||
    (embeddedClient.lname as string) ||
    (cRaw.lname as string) ||
    "";
  const contactName = [first, last].filter(Boolean).join(" ").trim() || undefined;

  const email =
    clientRow?.email ||
    (docRaw?.email as string) ||
    (embeddedClient.email as string) ||
    (cRaw.email as string) ||
    undefined;

  const street =
    (docRaw?.street as string) ||
    (cRaw.p_street as string) ||
    (embeddedClient.p_street as string) ||
    (cRaw.street as string) ||
    undefined;

  const street2 =
    (docRaw?.street2 as string) ||
    (cRaw.p_street2 as string) ||
    (embeddedClient.p_street2 as string) ||
    undefined;

  const city =
    (docRaw?.city as string) ||
    (cRaw.p_city as string) ||
    (embeddedClient.p_city as string) ||
    undefined;

  const province =
    (docRaw?.province as string) ||
    (cRaw.p_province as string) ||
    (embeddedClient.p_province as string) ||
    undefined;

  const postalCode =
    (docRaw?.code as string) ||
    (cRaw.p_code as string) ||
    (embeddedClient.p_code as string) ||
    (cRaw.postalCode as string) ||
    undefined;

  const country =
    (docRaw?.country as string) ||
    (cRaw.p_country as string) ||
    (embeddedClient.p_country as string) ||
    (cRaw.country as string) ||
    undefined;

  const phone =
    clientRow?.phone ||
    (cRaw.bus_phone as string) ||
    (cRaw.mob_phone as string) ||
    (cRaw.home_phone as string) ||
    (embeddedClient.bus_phone as string) ||
    undefined;

  // The client's tax ID (and its name, "VAT"), from the same record as the number.
  const vatSource = [docRaw ?? {}, cRaw, embeddedClient].find(
    (r) => typeof r.vat_number === "string" && r.vat_number.trim(),
  );
  const vatNumber = vatSource ? String(vatSource.vat_number).trim() : undefined;
  const vatName =
    vatSource && typeof vatSource.vat_name === "string" && vatSource.vat_name.trim()
      ? vatSource.vat_name.trim()
      : undefined;

  if (!organization && !contactName && !email && !id) return undefined;

  const language = clientRow?.language || (cRaw.language as string) || undefined;

  return {
    id,
    organization: organization || contactName || "Client",
    contactName,
    firstName: first || undefined,
    email,
    street,
    street2,
    city,
    province,
    postalCode,
    country,
    phone,
    vatNumber,
    vatName,
    language,
    currencyCode: clientRow?.currencyCode || (cRaw.currency_code as string) || undefined,
    lateReminders: clientRow ? normalizeReminders(clientRow.lateRemindersJson) : null,
    lateFee: clientRow ? normalizeLateFee(clientRow.lateFeeJson) : null,
  };
}

export function mapRawLinesToPaperLines(raw?: Raw): PaperLineItem[] {
  const arr = (raw?.lines as Raw[] | undefined) ?? [];
  return arr.map((l, idx) => {
    const rate = amt(l.rate ?? l.unitCost ?? l.unit_cost ?? 0);
    const qty = amt(l.qty ?? l.quantity ?? 1);
    const lineTotal = amt(l.lineTotal ?? l.amount) || rate * qty;
    const taxName1 = l.taxName1 ? String(l.taxName1) : undefined;
    const taxPercent1 = lineTaxPercent(l, 1) || undefined;
    const taxName2 = l.taxName2 ? String(l.taxName2) : undefined;
    const taxPercent2 = lineTaxPercent(l, 2) || undefined;
    return {
      id: String(l.lineid ?? l.id ?? `line-${idx + 1}`),
      name: String(l.name ?? ""),
      description: l.description ? String(l.description) : "",
      rate,
      qty: qty || 1,
      taxName1,
      taxPercent1,
      taxName2,
      taxPercent2,
      ...((l.compoundedTax ?? l.compounded_tax) ? { compoundedTax: true } : {}),
      lineTotal,
      modernTimeEntries: Array.isArray(l.modern_time_entries)
        ? (l.modern_time_entries as unknown[]).map(String)
        : [],
      projectSourceId:
        l.project_id != null && l.project_id !== "" ? String(l.project_id) : undefined,
      ...(isLateFeeLine(l) ? { lateFee: true } : {}),
      ...((l.itemSourceId ?? l.itemid) ? { itemSourceId: String(l.itemSourceId ?? l.itemid) } : {}),
    };
  });
}

export function computeTaxesFromPaperLines(
  lines: PaperLineItem[],
  explicitTaxes?: PaperTaxBreakdown[],
  includeZeroTaxFallback = false,
  discountPercent?: number,
): PaperTaxBreakdown[] {
  if (explicitTaxes && explicitTaxes.length > 0) return explicitTaxes;
  const list = computeDocumentTotals(lines, { discountPercent }).taxes;
  if (list.length === 0 && includeZeroTaxFallback) {
    return [{ name: "Tax", amount: 0 }];
  }
  return list;
}

function useClientOptions(): Option[] {
  const clients = useResourceList<ClientRow>("clients");
  const names = clientNameMap(clients.data);
  return Array.from(names.entries()).map(([value, label]) => ({ value, label }));
}

/**
 * Catalog items flagged as taxable (`tax1`/`tax2` from an import) map to the user's own tax records
 * by name. Never invent a tax name or rate.
 */
function catalogItemTax(raw: Raw, taxRows: GenericRow[] | undefined): Partial<CatalogItemOption> {
  // Imported items reference a tax by id (FreshBooks `tax1`) or by name. 0/empty means "no tax".
  const ref = raw.tax1 ?? raw.taxName1;
  if (ref === undefined || ref === null || ref === "" || ref === 0 || ref === "0" || ref === false)
    return {};
  const key = String(ref);
  const row = (taxRows ?? []).find((t) => {
    const tr = (t.rawJson ?? {}) as Raw;
    return (
      t.sourceId === key ||
      String(tr.taxid ?? tr.id ?? "") === key ||
      String(tr.name ?? t.title ?? "") === key
    );
  });
  if (!row) return {};
  const tr = (row.rawJson ?? {}) as Raw;
  const name = String(tr.name ?? row.title ?? "").trim();
  const percent = amt(tr.amount ?? row.amount);
  return name && percent ? { taxName1: name, taxPercent1: percent } : {};
}

function usePaperEditorResources() {
  const clientsQuery = useResourceList<ClientRow>("clients");
  const itemsQuery = useResourceList<GenericRow>("items");
  const servicesQuery = useResourceList<GenericRow>("services");
  const taxesQuery = useResourceList<GenericRow>("taxes");

  const taxRowsForCatalog = taxesQuery.data;

  const paperClients = useMemo<PaperClientInfo[]>(() => {
    return (clientsQuery.data ?? [])
      .map((c) => mapClientRowToPaperClient(c))
      .filter((c): c is PaperClientInfo => Boolean(c));
  }, [clientsQuery.data]);

  const catalogItems = useMemo<CatalogItemOption[]>(() => {
    const list: CatalogItemOption[] = [];
    for (const item of itemsQuery.data ?? []) {
      const raw = (item.rawJson ?? {}) as Raw;
      const name = String(raw.name ?? item.title ?? "").trim();
      if (!name) continue;
      const inventory = (item as { inventory?: string | null }).inventory;
      list.push({
        id: `item-${item.sourceId}`,
        itemSourceId: item.sourceId,
        stock:
          inventory !== null && inventory !== undefined && String(inventory).trim() !== ""
            ? Number(inventory)
            : null,
        name,
        description: raw.description ? String(raw.description) : undefined,
        rate: amt(raw.unit_cost ?? item.amount ?? 0),
        ...catalogItemTax(raw, taxRowsForCatalog),
      });
    }
    for (const srv of servicesQuery.data ?? []) {
      const raw = (srv.rawJson ?? {}) as Raw;
      const name = String(raw.name ?? srv.title ?? "").trim();
      if (!name) continue;
      list.push({
        id: `srv-${srv.sourceId}`,
        name,
        description: raw.description ? String(raw.description) : undefined,
        rate: amt(raw.rate ?? srv.amount ?? 0),
      });
    }
    return list;
  }, [itemsQuery.data, servicesQuery.data, taxRowsForCatalog]);

  const availableTaxes = useMemo<TaxOption[]>(() => {
    const rows = taxesQuery.data ?? [];
    // No built-in defaults: taxes come only from the user's configured tax records.
    const seen = new Set<string>();
    const out: TaxOption[] = [];
    for (const t of rows) {
      const raw = (t.rawJson ?? {}) as Raw;
      const name = String(raw.name ?? t.title ?? "Tax").trim();
      const percent = amt(raw.amount ?? t.amount ?? 0);
      const key = `${name}:${percent}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: t.sourceId,
        name,
        percent,
        number: raw.number ? String(raw.number) : undefined,
        compound: Boolean((t as { compound?: unknown }).compound ?? raw.compound),
      });
    }
    return out;
  }, [taxesQuery.data]);

  const loading =
    clientsQuery.isLoading ||
    itemsQuery.isLoading ||
    servicesQuery.isLoading ||
    taxesQuery.isLoading;
  return {
    paperClients,
    catalogItems,
    availableTaxes,
    clientsList: clientsQuery.data ?? [],
    loading,
  };
}

function paperDocToApiBody(
  doc: PaperDocumentData,
  statusOverride?: string,
): Record<string, unknown> {
  const currencyCode = doc.currencyCode || defaultCurrency();
  const isProposal = doc.type === "proposal";
  const mappedLines = doc.lines.map((l) => {
    const qty = Number(l.qty) || 1;
    const unitCost = Number(l.rate) || 0;
    const lineTotals = computeDocumentTotals([{ ...l, qty }]);
    const baseAmount = lineTotals.subtotal;
    const amountWithTax = lineTotals.total;
    return {
      name: l.name || "Item",
      description: l.description ?? "",
      qty,
      quantity: qty,
      rate: unitCost,
      unitCost,
      // Unit costs keep up to 4 decimals (e.g. 0.333); the server rounds only the line amount.
      unit_cost: { amount: formatUnitCost(unitCost), code: currencyCode },
      amount: { amount: baseAmount.toFixed(2), code: currencyCode },
      lineTotal: baseAmount,
      taxName1: l.taxName1 ?? null,
      taxPercent1: l.taxPercent1 ?? 0,
      taxRate1: l.taxPercent1 ?? 0,
      // taxAmountN follows the FreshBooks line convention (a percent); the rate is also in taxPercentN/taxRateN.
      taxAmount1: l.taxPercent1 ? String(l.taxPercent1) : "0",
      taxName2: l.taxName2 ?? null,
      taxPercent2: l.taxPercent2 ?? 0,
      taxRate2: l.taxPercent2 ?? 0,
      taxAmount2: l.taxPercent2 ? String(l.taxPercent2) : "0",
      totalWithTax: amountWithTax,
      // The time this line bills: a removed line releases its time on the server.
      modernTimeEntries: l.modernTimeEntries ?? [],
      ...(l.projectSourceId ? { projectSourceId: l.projectSourceId } : {}),
      // The catalog item it sells: stock moves with it once the invoice is sent.
      ...(l.itemSourceId ? { itemSourceId: l.itemSourceId } : {}),
      // Kept on save, so the line stays a late fee whatever its name says.
      ...(l.lateFee ? { lateFee: true } : {}),
    };
  });

  const firstLineDesc = mappedLines[0]?.description || mappedLines[0]?.name || "";

  return {
    clientSourceId: doc.client?.id ?? null,
    organization: doc.client?.organization ?? null,
    current_organization: doc.client?.organization ?? null,
    email: doc.client?.email ?? null,
    street: doc.client?.street ?? "",
    street2: doc.client?.street2 ?? "",
    city: doc.client?.city ?? "",
    province: doc.client?.province ?? "",
    code: doc.client?.postalCode ?? "",
    country: doc.client?.country ?? "",
    invoiceNumber: doc.documentNumber,
    estimateNumber: doc.documentNumber,
    createDate: doc.issueDate,
    dueDate: doc.dueDate,
    currencyCode,
    language: doc.language || undefined,
    poNumber: doc.poNumber ?? "",
    po_number: doc.poNumber ?? "",
    description: firstLineDesc,
    notes: doc.notes ?? "",
    terms: doc.terms ?? "",
    lines: mappedLines,
    subtotal: doc.subtotal,
    discountPercent: doc.discountPercent ?? 0,
    discount_value: String(doc.discountPercent ?? 0),
    discountAmount: doc.discountAmount ?? 0,
    // A flat discount (no percent) is saved as the discount amount; 0 with a percent.
    discountTotal: doc.discountPercent ? 0 : (doc.discountAmount ?? 0),
    taxes: doc.taxes ?? [],
    total: doc.total,
    amount: String(doc.total ?? 0),
    // Without a percent, the amount alone is a flat deposit, and 0 clears any deposit.
    depositPercent: doc.depositPercent,
    depositAmount: doc.depositAmount ?? 0,
    ...(doc.type === "invoice" ? { allowPartialPayments: doc.allowPartialPayments ?? null } : {}),
    // A payment schedule (null removes it), when the editor sent one.
    ...(doc.type === "invoice" && doc.paymentScheduleInput !== undefined
      ? { paymentSchedule: doc.paymentScheduleInput }
      : {}),
    type: doc.type ?? "invoice",
    // One schema for proposals everywhere: documentType + an array of {id,title,type,content} sections.
    documentType: isProposal
      ? "proposal"
      : doc.type === "estimate"
        ? "estimate"
        : (doc.type ?? "invoice"),
    rich_proposal: isProposal,
    proposalSections: isProposal ? (doc.proposalSections ?? []) : [],
    // Only a style chosen in the editor is saved on the document; otherwise it follows Settings → Brand Appearance.
    ...(doc.styleOverride
      ? {
          accentColor: doc.accentColor,
          fontFamily: doc.fontFamily,
          templateStyle: doc.templateStyle,
          styleOverride: true,
        }
      : {}),
    onlinePaymentsEnabled: doc.onlinePaymentsEnabled ?? true,
    paymentRemindersEnabled: doc.paymentRemindersEnabled ?? true,
    lateFeesEnabled: doc.lateFeesEnabled ?? false,
    // Only when edited in the invoice's settings panel (see PaperDocument).
    ...(doc.lateReminders !== undefined ? { lateReminders: doc.lateReminders } : {}),
    ...(doc.lateFee !== undefined ? { lateFee: doc.lateFee } : {}),
    attachments: doc.attachments ?? [],
    ...(statusOverride ? { status: statusOverride, uiStatus: statusOverride } : {}),
  };
}

// ============================ Invoice / Estimate / Proposal Paper Editors ============================

/** Wraps a save handler so a failed request shows an error toast instead of an unhandled rejection. */
function guardSave(
  toast: (msg: string, kind?: "default" | "success" | "error") => void,
  fn: () => unknown,
) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      toast(
        err instanceof FormProblem ? err.message : `Couldn't save: ${errorMessage(err)}`,
        "error",
      );
    }
  };
}

/** One inline "Add client" implementation for every editor: splits the contact name and keeps city/country. */
function useInlineClientCreator(currency?: string) {
  const createClient = useCreateResource<ClientRow>("clients");
  const toast = useToast();
  return async (c: PaperClientInfo): Promise<PaperClientInfo> => {
    const parts = (c.contactName ?? "").trim().split(/\s+/).filter(Boolean);
    const res = await createClient.mutateAsync({
      organization: c.organization,
      firstName: parts[0] ?? "",
      lastName: parts.slice(1).join(" "),
      email: c.email,
      p_city: c.city ?? "",
      p_country: c.country ?? "",
      currencyCode: currency || defaultCurrency(),
    });
    const id = res.data?.sourceId;
    if (!id) throw new Error("The server didn't return the new client.");
    toast(`Client ${c.organization || c.contactName} created`, "success");
    return { ...c, id };
  };
}

export function InvoiceFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const createInvoice = useCreateResource<InvoiceRow>("invoices");
  const {
    paperClients,
    catalogItems,
    availableTaxes,
    loading: resourcesLoading,
  } = usePaperEditorResources();

  const [pendingSendDoc, setPendingSendDoc] = useState<PaperDocumentData | null>(null);
  // Set once the draft is saved during a send attempt, so a retry doesn't create a duplicate.
  const [createdId, setCreatedId] = useState<string | null>(null);

  const preselectedClient = useMemo(() => {
    if (typeof window === "undefined") return undefined;
    const params = new URLSearchParams(window.location.search);
    const cid = params.get("clientId") || params.get("clientid") || params.get("client");
    if (!cid) return undefined;
    return paperClients.find((c) => c.id === cid);
  }, [paperClients]);

  const handleCreateInlineClient = useInlineClientCreator();

  const handleSaveDraft = async (doc: PaperDocumentData) => {
    if (!doc.client?.id) {
      toast("Please select or add a client before saving", "error");
      return;
    }
    const body = paperDocToApiBody(doc, "draft");
    let res: Awaited<ReturnType<typeof createInvoice.mutateAsync>>;
    try {
      res = await createInvoice.mutateAsync(body);
    } catch (err) {
      toast(`Couldn't save the invoice: ${errorMessage(err)}`, "error");
      return;
    }
    toast(`Invoice ${res.data?.invoiceNumber ?? doc.documentNumber} saved as draft`, "success");
    const id = res.data?.sourceId;
    if (id) navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: id }) });
    else navigate({ to: "/invoices" });
  };

  const handleSendInit = (doc: PaperDocumentData) => {
    if (!doc.client?.id) {
      toast("Please select or add a client before sending", "error");
      return;
    }
    setPendingSendDoc(doc);
  };

  return (
    <>
      <PaperDocumentEditor
        type="invoice"
        initialData={{
          documentNumber: "",
          currencyCode: defaultCurrency(),
          client: preselectedClient,
          terms: "",
          notes: "",
        }}
        clients={paperClients}
        catalogItems={catalogItems}
        availableTaxes={availableTaxes}
        saving={createInvoice.isPending}
        loading={resourcesLoading}
        onCancel={() => navigate({ to: "/invoices" })}
        onSaveDraft={handleSaveDraft}
        onSend={handleSendInit}
        onCreateInlineClient={handleCreateInlineClient}
        attachmentsSlot={<DocumentAttachments kind="invoice" sourceId={undefined} compact />}
      />

      {pendingSendDoc && (
        <FbSendEmailModal
          open={true}
          onClose={() => {
            setPendingSendDoc(null);
            if (createdId)
              navigate({
                to: "/invoices/$invoiceId",
                params: (p) => ({ ...p, invoiceId: createdId }),
              });
          }}
          documentType="Invoice"
          documentNumber={pendingSendDoc.documentNumber}
          recipientEmail={pendingSendDoc.client?.email ?? ""}
          clientSourceId={pendingSendDoc.client?.id}
          recipientName={emailGreetingName(pendingSendDoc.client)}
          language={pendingSendDoc.client?.language}
          amountFormatted={money(
            pendingSendDoc.amountDue ?? pendingSendDoc.total ?? 0,
            pendingSendDoc.currencyCode ?? defaultCurrency(),
          )}
          amount={pendingSendDoc.amountDue ?? pendingSendDoc.total ?? 0}
          currencyCode={pendingSendDoc.currencyCode ?? defaultCurrency()}
          onSent={async (emailPayload) => {
            // Save as a draft first (once), then send. The server marks it sent only after delivery.
            let id = createdId;
            if (!id) {
              const res = await createInvoice.mutateAsync(
                paperDocToApiBody(pendingSendDoc, "draft"),
              );
              id = res.data?.sourceId ?? null;
              if (!id) throw new Error("The invoice could not be saved, so it was not sent.");
              setCreatedId(id);
            }
            const sendRes = await apiSend(
              `/api/resources/invoices/${id}/actions/send_by_email`,
              "POST",
              {
                ...emailPayload,
                clientSourceId: pendingSendDoc.client?.id,
              },
            );
            assertEmailDelivered(sendRes);
            const sentId = id;
            navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId: sentId }) });
            return sendRes;
          }}
        />
      )}
    </>
  );
}

export function InvoiceEditPage() {
  const { invoiceId } = useParams({ from: "/invoices/$invoiceId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<InvoiceRow>("invoices", invoiceId);
  const updateInvoice = useUpdateResource<InvoiceRow>("invoices");
  const invoiceAttachments = useDocumentAttachments("invoice", invoiceId);
  const {
    paperClients,
    catalogItems,
    availableTaxes,
    clientsList,
    loading: resourcesLoading,
  } = usePaperEditorResources();
  const createInlineClient = useInlineClientCreator(data?.data?.currencyCode ?? undefined);
  const today = useToday();
  const [pendingSendDoc, setPendingSendDoc] = useState<PaperDocumentData | null>(null);

  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Invoice not found"
        error={error}
        onBack={() => navigate({ to: "/invoices" })}
        backLabel="Back to invoices"
      />
    );

  const inv = data.data;
  const raw = (inv.rawJson ?? {}) as Raw;
  const matchedClientRow = clientsList.find((c) => c.sourceId === inv.clientSourceId);
  const clientInfo = mapClientRowToPaperClient(matchedClientRow, raw);
  const lines = mapRawLinesToPaperLines(raw);
  // What the payments add up to (can be more than the total when overpaid).
  const paidAmount =
    inv.paidAmount != null
      ? amt(inv.paidAmount)
      : Math.max(0, amt(inv.amount) - amt(inv.outstanding ?? inv.amount));

  const initialData: Partial<PaperDocumentData> = {
    type: "invoice",
    // Lets the editor count the stock this invoice already holds (sent invoices have taken it).
    status: String((inv as { displayStatus?: string }).displayStatus ?? inv.status ?? "draft"),
    documentNumber: inv.invoiceNumber ?? inv.sourceId,
    issueDate: inv.createDate ?? today,
    dueDate: inv.dueDate ?? inv.createDate ?? today,
    poNumber: String(raw.po_number ?? raw.poNumber ?? ""),
    currencyCode: inv.currencyCode ?? defaultCurrency(),
    language: raw.language ? String(raw.language) : undefined,
    client: clientInfo,
    lines: lines.length > 0 ? lines : undefined,
    discountPercent: amt(raw.discountPercent ?? raw.discount_value ?? 0),
    // A flat discount: the stored discount, used when there is no percent.
    discountAmount: Math.abs(amt(inv.discountTotal ?? 0)) || undefined,
    paymentScheduleInput: invoicePaymentSchedule(raw),
    depositPercent: amt(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent ?? 0),
    depositAmount: amt(raw.depositAmount ?? raw.deposit_amount ?? 0),
    amountPaid: paidAmount,
    notes: String(raw.notes ?? ""),
    terms: String(raw.terms ?? ""),
    ...documentStyle(raw),
    onlinePaymentsEnabled:
      raw.onlinePaymentsEnabled !== undefined ? Boolean(raw.onlinePaymentsEnabled) : true,
    paymentRemindersEnabled:
      raw.paymentRemindersEnabled !== undefined ? Boolean(raw.paymentRemindersEnabled) : true,
    lateFeesEnabled: Boolean(raw.lateFeesEnabled),
    lateReminders: normalizeReminders(inv.lateRemindersJson),
    lateFee: normalizeLateFee(inv.lateFeeJson),
    allowPartialPayments:
      typeof raw.allowPartialPayments === "boolean" ? raw.allowPartialPayments : null,
    attachments: Array.isArray(raw.attachments)
      ? (raw.attachments as Array<{ name: string; size?: string }>)
      : [],
  };

  const back = () => navigate({ to: "/invoices/$invoiceId", params: (p) => ({ ...p, invoiceId }) });

  const handleSave = async (doc: PaperDocumentData) => {
    const body = paperDocToApiBody(doc);
    try {
      await updateInvoice.mutateAsync({ sourceId: invoiceId, body });
    } catch (err) {
      toast(`Couldn't save the invoice: ${errorMessage(err)}`, "error");
      return;
    }
    toast(`Invoice ${doc.documentNumber} updated`, "success");
    back();
  };

  return (
    <>
      <PaperDocumentEditor
        type="invoice"
        mode="edit"
        initialData={initialData}
        clients={paperClients}
        catalogItems={catalogItems}
        availableTaxes={availableTaxes}
        saving={updateInvoice.isPending}
        loading={resourcesLoading}
        onCancel={back}
        onSaveDraft={handleSave}
        onSend={(doc) => setPendingSendDoc(doc)}
        onCreateInlineClient={createInlineClient}
        attachmentsSlot={<DocumentAttachments kind="invoice" sourceId={invoiceId} compact />}
      />

      {pendingSendDoc && (
        <FbSendEmailModal
          open={true}
          onClose={() => setPendingSendDoc(null)}
          documentType="Invoice"
          attachmentCount={invoiceAttachments.data?.length ?? 0}
          documentNumber={pendingSendDoc.documentNumber}
          recipientEmail={pendingSendDoc.client?.email ?? ""}
          clientSourceId={pendingSendDoc.client?.id}
          recipientName={emailGreetingName(pendingSendDoc.client)}
          language={pendingSendDoc.client?.language}
          amountFormatted={money(
            pendingSendDoc.amountDue ?? pendingSendDoc.total ?? 0,
            pendingSendDoc.currencyCode ?? defaultCurrency(),
          )}
          amount={pendingSendDoc.amountDue ?? pendingSendDoc.total ?? 0}
          currencyCode={pendingSendDoc.currencyCode ?? defaultCurrency()}
          onSent={async (emailPayload) => {
            await updateInvoice.mutateAsync({
              sourceId: invoiceId,
              body: paperDocToApiBody(pendingSendDoc),
            });
            const sendRes = await apiSend(
              `/api/resources/invoices/${invoiceId}/actions/send_by_email`,
              "POST",
              {
                ...emailPayload,
                clientSourceId: pendingSendDoc.client?.id,
              },
            );
            assertEmailDelivered(sendRes);
            back();
            return sendRes;
          }}
        />
      )}
    </>
  );
}

export function EstimateFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const createEstimate = useCreateResource<EstimateRow>("estimates");
  const {
    paperClients,
    catalogItems,
    availableTaxes,
    loading: resourcesLoading,
  } = usePaperEditorResources();
  const createInlineClient = useInlineClientCreator();
  const [pendingSendDoc, setPendingSendDoc] = useState<PaperDocumentData | null>(null);
  // Set once the draft is saved during a send attempt, so a retry doesn't create a duplicate.
  const [createdId, setCreatedId] = useState<string | null>(null);

  const isProposalQuery = useMemo(() => {
    if (typeof window === "undefined") return false;
    const params = new URLSearchParams(window.location.search);
    return (
      params.get("type") === "proposal" ||
      params.get("richProposal") === "true" ||
      params.get("defaultSections") === "true"
    );
  }, []);

  const preselectedClient = useMemo(() => {
    if (typeof window === "undefined") return undefined;
    const params = new URLSearchParams(window.location.search);
    const cid = params.get("clientId") || params.get("clientid") || params.get("client");
    if (!cid) return undefined;
    return paperClients.find((c) => c.id === cid);
  }, [paperClients]);

  const handleSaveDraft = async (doc: PaperDocumentData) => {
    if (!doc.client?.id) {
      toast("Please select or add a client before saving", "error");
      return;
    }
    const body = paperDocToApiBody(doc, "draft");
    let res: Awaited<ReturnType<typeof createEstimate.mutateAsync>>;
    try {
      res = await createEstimate.mutateAsync(body);
    } catch (err) {
      toast(
        `Couldn't save the ${doc.type === "proposal" ? "proposal" : "estimate"}: ${errorMessage(err)}`,
        "error",
      );
      return;
    }
    toast(
      `${doc.type === "proposal" ? "Proposal" : "Estimate"} ${res.data?.estimateNumber ?? doc.documentNumber} saved`,
      "success",
    );
    const id = res.data?.sourceId;
    if (id) navigate({ to: "/estimates/$estimateId", params: (p) => ({ ...p, estimateId: id }) });
    else navigate({ to: "/estimates" });
  };

  return (
    <>
      <PaperDocumentEditor
        type={isProposalQuery ? "proposal" : "estimate"}
        initialData={{
          type: isProposalQuery ? "proposal" : "estimate",
          documentNumber: "",
          currencyCode: defaultCurrency(),
          client: preselectedClient,
          terms: "",
          notes: "",
        }}
        clients={paperClients}
        catalogItems={catalogItems}
        availableTaxes={availableTaxes}
        saving={createEstimate.isPending}
        loading={resourcesLoading}
        onCancel={() => navigate({ to: "/estimates" })}
        onSaveDraft={handleSaveDraft}
        attachmentsSlot={<DocumentAttachments kind="estimate" sourceId={undefined} compact />}
        onSend={(doc) => {
          if (!doc.client?.id) {
            toast("Please select or add a client before sending", "error");
            return;
          }
          setPendingSendDoc(doc);
        }}
        onCreateInlineClient={createInlineClient}
      />

      {pendingSendDoc && (
        <FbSendEmailModal
          open={true}
          onClose={() => {
            setPendingSendDoc(null);
            if (createdId)
              navigate({
                to: "/estimates/$estimateId",
                params: (p) => ({ ...p, estimateId: createdId }),
              });
          }}
          documentType={pendingSendDoc.type === "proposal" ? "Proposal" : "Estimate"}
          documentNumber={pendingSendDoc.documentNumber}
          recipientEmail={pendingSendDoc.client?.email ?? ""}
          clientSourceId={pendingSendDoc.client?.id}
          recipientName={emailGreetingName(pendingSendDoc.client)}
          language={pendingSendDoc.client?.language}
          amountFormatted={money(
            pendingSendDoc.total ?? 0,
            pendingSendDoc.currencyCode ?? defaultCurrency(),
          )}
          amount={pendingSendDoc.total ?? 0}
          currencyCode={pendingSendDoc.currencyCode ?? defaultCurrency()}
          onSent={async (emailPayload) => {
            // Save as a draft first (once), then send. The server marks it sent only after delivery.
            let id = createdId;
            if (!id) {
              const res = await createEstimate.mutateAsync(
                paperDocToApiBody(pendingSendDoc, "draft"),
              );
              id = res.data?.sourceId ?? null;
              if (!id) throw new Error("The document could not be saved, so it was not sent.");
              setCreatedId(id);
            }
            const sendRes = await apiSend(
              `/api/resources/estimates/${id}/actions/send_by_email`,
              "POST",
              {
                ...emailPayload,
                clientSourceId: pendingSendDoc.client?.id,
              },
            );
            assertEmailDelivered(sendRes);
            const sentId = id;
            navigate({
              to: "/estimates/$estimateId",
              params: (p) => ({ ...p, estimateId: sentId }),
            });
            return sendRes;
          }}
        />
      )}
    </>
  );
}

export function EstimateEditPage() {
  const { estimateId } = useParams({ from: "/estimates/$estimateId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<EstimateRow>("estimates", estimateId);
  const updateEstimate = useUpdateResource<EstimateRow>("estimates");
  const estimateAttachments = useDocumentAttachments("estimate", estimateId);
  const {
    paperClients,
    catalogItems,
    availableTaxes,
    clientsList,
    loading: resourcesLoading,
  } = usePaperEditorResources();
  const createInlineClient = useInlineClientCreator(data?.data?.currencyCode ?? undefined);
  const today = useToday();
  const [pendingSendDoc, setPendingSendDoc] = useState<PaperDocumentData | null>(null);

  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Estimate not found"
        error={error}
        onBack={() => navigate({ to: "/estimates" })}
        backLabel="Back to estimates"
      />
    );

  const est = data.data;
  const raw = (est.rawJson ?? {}) as Raw;
  const matchedClientRow = clientsList.find((c) => c.sourceId === est.clientSourceId);
  const clientInfo = mapClientRowToPaperClient(matchedClientRow, raw);
  const lines = mapRawLinesToPaperLines(raw);
  const isProposal = Boolean(
    raw.documentType === "proposal" ||
    raw.rich_proposal ||
    raw.type === "proposal" ||
    (Array.isArray(raw.proposalSections) && raw.proposalSections.length > 0),
  );

  const initialData: Partial<PaperDocumentData> = {
    type: isProposal ? "proposal" : "estimate",
    documentNumber: est.estimateNumber ?? est.sourceId,
    issueDate: est.createDate ?? today,
    dueDate: String(raw.dueDate ?? est.createDate ?? today),
    poNumber: String(raw.po_number ?? raw.poNumber ?? ""),
    currencyCode: est.currencyCode ?? defaultCurrency(),
    language: raw.language ? String(raw.language) : undefined,
    client: clientInfo,
    lines: lines.length > 0 ? lines : undefined,
    discountPercent: amt(raw.discountPercent ?? raw.discount_value ?? 0),
    discountAmount: Math.abs(amt(est.discountTotal ?? 0)) || undefined,
    depositPercent: amt(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent ?? 0),
    depositAmount: amt(raw.depositAmount ?? raw.deposit_amount ?? 0),
    notes: String(raw.notes ?? ""),
    terms: String(raw.terms ?? ""),
    proposalSections: Array.isArray(raw.proposalSections)
      ? (raw.proposalSections as PaperProposalSection[])
      : undefined,
    ...documentStyle(raw),
    onlinePaymentsEnabled:
      raw.onlinePaymentsEnabled !== undefined ? Boolean(raw.onlinePaymentsEnabled) : true,
    paymentRemindersEnabled:
      raw.paymentRemindersEnabled !== undefined ? Boolean(raw.paymentRemindersEnabled) : true,
    lateFeesEnabled: Boolean(raw.lateFeesEnabled),
    attachments: Array.isArray(raw.attachments)
      ? (raw.attachments as Array<{ name: string; size?: string }>)
      : [],
  };

  const back = () =>
    navigate({ to: "/estimates/$estimateId", params: (p) => ({ ...p, estimateId }) });

  const handleSave = async (doc: PaperDocumentData) => {
    const body = paperDocToApiBody(doc);
    try {
      await updateEstimate.mutateAsync({ sourceId: estimateId, body });
    } catch (err) {
      toast(
        `Couldn't save the ${doc.type === "proposal" ? "proposal" : "estimate"}: ${errorMessage(err)}`,
        "error",
      );
      return;
    }
    toast(
      `${doc.type === "proposal" ? "Proposal" : "Estimate"} ${doc.documentNumber} saved`,
      "success",
    );
    back();
  };

  return (
    <>
      <PaperDocumentEditor
        type={isProposal ? "proposal" : "estimate"}
        mode="edit"
        initialData={initialData}
        clients={paperClients}
        catalogItems={catalogItems}
        availableTaxes={availableTaxes}
        saving={updateEstimate.isPending}
        loading={resourcesLoading}
        onCancel={back}
        onSaveDraft={handleSave}
        onSend={(doc) => setPendingSendDoc(doc)}
        onCreateInlineClient={createInlineClient}
        attachmentsSlot={<DocumentAttachments kind="estimate" sourceId={estimateId} compact />}
      />

      {pendingSendDoc && (
        <FbSendEmailModal
          open={true}
          onClose={() => setPendingSendDoc(null)}
          documentType={pendingSendDoc.type === "proposal" ? "Proposal" : "Estimate"}
          attachmentCount={estimateAttachments.data?.length ?? 0}
          documentNumber={pendingSendDoc.documentNumber}
          recipientEmail={pendingSendDoc.client?.email ?? ""}
          clientSourceId={pendingSendDoc.client?.id}
          recipientName={emailGreetingName(pendingSendDoc.client)}
          language={pendingSendDoc.client?.language}
          amountFormatted={money(
            pendingSendDoc.total ?? 0,
            pendingSendDoc.currencyCode ?? defaultCurrency(),
          )}
          amount={pendingSendDoc.total ?? 0}
          currencyCode={pendingSendDoc.currencyCode ?? defaultCurrency()}
          onSent={async (emailPayload) => {
            await updateEstimate.mutateAsync({
              sourceId: estimateId,
              body: paperDocToApiBody(pendingSendDoc),
            });
            const sendRes = await apiSend(
              `/api/resources/estimates/${estimateId}/actions/send_by_email`,
              "POST",
              {
                ...emailPayload,
                clientSourceId: pendingSendDoc.client?.id,
              },
            );
            assertEmailDelivered(sendRes);
            back();
            return sendRes;
          }}
        />
      )}
    </>
  );
}

// ============================ Rich Client Form (Billing, Shipping, Secondary Contacts, VAT, Settings) ============================

export type SecondaryContact = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
};

export type ClientValues = {
  firstName: string;
  lastName: string;
  organization: string;
  email: string;
  phone: string;
  mobilePhone: string;
  currencyCode: string;
  language: string;
  // Billing Address
  p_street: string;
  p_street2: string;
  p_city: string;
  p_province: string;
  p_code: string;
  p_country: string;
  // Shipping Address
  shippingSameAsBilling: boolean;
  s_street: string;
  s_street2: string;
  s_city: string;
  s_province: string;
  s_code: string;
  s_country: string;
  // Secondary Contacts
  contacts: SecondaryContact[];
  // Tax / VAT & Settings
  vatName: string;
  vatNumber: string;
  allowLateFees: boolean;
  lateFeePercent: string;
  allowLateNotifications: boolean;
  allowEmailIncludePdf: boolean;
  note: string;
  /** The client's own reminders and late fee; null = Settings → Reminders (src/server/reminders). */
  lateReminders: LateReminder[] | null;
  lateFee: LateFee | null;
  /** Sent only when changed: saving a client's reminders also updates their unpaid invoices. */
  lateTouched: { reminders: boolean; fee: boolean };
};

const emptyClient: ClientValues = {
  firstName: "",
  lastName: "",
  organization: "",
  email: "",
  phone: "",
  mobilePhone: "",
  currencyCode: "",
  language: "en",
  p_street: "",
  p_street2: "",
  p_city: "",
  p_province: "",
  p_code: "",
  p_country: "",
  shippingSameAsBilling: true,
  s_street: "",
  s_street2: "",
  s_city: "",
  s_province: "",
  s_code: "",
  s_country: "",
  contacts: [],
  vatName: "VAT / Tax ID",
  vatNumber: "",
  allowLateFees: false,
  lateFeePercent: "",
  allowLateNotifications: false,
  allowEmailIncludePdf: true,
  note: "",
  lateReminders: null,
  lateFee: null,
  lateTouched: { reminders: false, fee: false },
};

function ClientForm({
  initial,
  title,
  saving,
  onSubmit,
  onCancel,
}: {
  initial: ClientValues;
  title: string;
  saving: boolean;
  onSubmit: (v: ClientValues) => void | Promise<void>;
  onCancel: () => void;
}) {
  const toast = useToast();
  const [f, setF] = useState<ClientValues>(initial);
  const set =
    <K extends keyof ClientValues>(k: K) =>
    (v: ClientValues[K]) =>
      setF((s) => ({ ...s, [k]: v }));

  const addSecondaryContact = () => {
    setF((s) => ({
      ...s,
      contacts: [
        ...s.contacts,
        { id: `contact-${Date.now()}`, firstName: "", lastName: "", email: "", phone: "" },
      ],
    }));
  };

  const updateSecondaryContact = (idx: number, patch: Partial<SecondaryContact>) => {
    setF((s) => ({
      ...s,
      contacts: s.contacts.map((c, i) => (i === idx ? { ...c, ...patch } : c)),
    }));
  };

  const removeSecondaryContact = (idx: number) => {
    setF((s) => ({
      ...s,
      contacts: s.contacts.filter((_, i) => i !== idx),
    }));
  };

  return (
    <FormShell
      title={title}
      onCancel={onCancel}
      onSave={guardSave(toast, () => onSubmit(f))}
      saving={saving}
      saveLabel="Save Client"
    >
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(0, 2fr) minmax(280px, 1fr)",
          gap: 24,
          alignItems: "start",
        }}
      >
        {/* Left Column: Primary Info, Contacts, Addresses, Notes */}
        <div style={{ display: "grid", gap: 24 }}>
          <div>
            <h3 style={{ margin: "0 0 14px", fontSize: 16, color: "var(--ui-navy)" }}>
              Basic Information
            </h3>
            <div className="form-grid">
              <TextField
                label="First Name"
                value={f.firstName}
                onChange={set("firstName")}
                placeholder="Jane"
              />
              <TextField
                label="Last Name"
                value={f.lastName}
                onChange={set("lastName")}
                placeholder="Doe"
              />
              <TextField
                label="Company / Organization Name"
                value={f.organization}
                onChange={set("organization")}
                full
                placeholder="e.g. Acme Inc."
              />
              <TextField
                label="Email Address"
                value={f.email}
                onChange={set("email")}
                type="email"
                placeholder="billing@example.com"
              />
              <TextField
                label="Work Phone Number"
                value={f.phone}
                onChange={set("phone")}
                placeholder="+1 (555) 234-5678"
              />
              <TextField
                label="Mobile Phone"
                value={f.mobilePhone}
                onChange={set("mobilePhone")}
                placeholder="Optional"
              />
            </div>

            {/* Secondary Contacts */}
            <div style={{ marginTop: 16 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: 10,
                }}
              >
                <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text-muted)" }}>
                  Secondary Contacts ({f.contacts.length})
                </span>
                <button type="button" className="btn sm" onClick={addSecondaryContact}>
                  <UserPlus size={14} /> Add Contact
                </button>
              </div>
              {f.contacts.length > 0 && (
                <div style={{ display: "grid", gap: 10 }}>
                  {f.contacts.map((ct, idx) => (
                    <div
                      key={ct.id}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "1fr 1fr 1.4fr 1fr auto",
                        gap: 8,
                        padding: 10,
                        background: "#f8fafc",
                        border: "1px solid var(--border)",
                        borderRadius: 6,
                        alignItems: "center",
                      }}
                    >
                      <input
                        className="input"
                        placeholder="First Name"
                        value={ct.firstName}
                        onChange={(e) => updateSecondaryContact(idx, { firstName: e.target.value })}
                      />
                      <input
                        className="input"
                        placeholder="Last Name"
                        value={ct.lastName}
                        onChange={(e) => updateSecondaryContact(idx, { lastName: e.target.value })}
                      />
                      <input
                        className="input"
                        type="email"
                        placeholder="Email address"
                        value={ct.email}
                        onChange={(e) => updateSecondaryContact(idx, { email: e.target.value })}
                      />
                      <input
                        className="input"
                        placeholder="Phone"
                        value={ct.phone}
                        onChange={(e) => updateSecondaryContact(idx, { phone: e.target.value })}
                      />
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => removeSecondaryContact(idx)}
                        title="Remove contact"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <hr style={{ border: 0, borderTop: "1px solid var(--border)", margin: 0 }} />

          {/* Billing Address */}
          <div>
            <h3 style={{ margin: "0 0 14px", fontSize: 16, color: "var(--ui-navy)" }}>
              Billing Address
            </h3>
            <div className="form-grid">
              <TextField
                label="Address Line 1"
                value={f.p_street}
                onChange={set("p_street")}
                full
                placeholder="Street address, P.O. box"
              />
              <TextField
                label="Address Line 2"
                value={f.p_street2}
                onChange={set("p_street2")}
                full
                placeholder="Suite, unit, building, floor, etc."
              />
              <TextField label="City" value={f.p_city} onChange={set("p_city")} />
              <TextField
                label="State / Province"
                value={f.p_province}
                onChange={set("p_province")}
              />
              <TextField label="ZIP / Postal Code" value={f.p_code} onChange={set("p_code")} />
              <TextField label="Country" value={f.p_country} onChange={set("p_country")} />
            </div>
          </div>

          {/* Shipping Address */}
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                marginBottom: 12,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 16, color: "var(--ui-navy)" }}>Shipping Address</h3>
              <Toggle
                checked={f.shippingSameAsBilling}
                onChange={set("shippingSameAsBilling")}
                label="Same as billing address"
              />
            </div>
            {!f.shippingSameAsBilling && (
              <div className="form-grid">
                <TextField
                  label="Shipping Street 1"
                  value={f.s_street}
                  onChange={set("s_street")}
                  full
                />
                <TextField
                  label="Shipping Street 2"
                  value={f.s_street2}
                  onChange={set("s_street2")}
                  full
                />
                <TextField label="City" value={f.s_city} onChange={set("s_city")} />
                <TextField
                  label="State / Province"
                  value={f.s_province}
                  onChange={set("s_province")}
                />
                <TextField label="ZIP / Postal Code" value={f.s_code} onChange={set("s_code")} />
                <TextField label="Country" value={f.s_country} onChange={set("s_country")} />
              </div>
            )}
          </div>

          <hr style={{ border: 0, borderTop: "1px solid var(--border)", margin: 0 }} />

          {/* Internal Notes */}
          <div>
            <Field label="Internal Client Notes" full>
              <textarea
                className="input"
                placeholder="Private notes about this client (not visible on invoices)..."
                value={f.note}
                onChange={(e) => set("note")(e.target.value)}
              />
            </Field>
          </div>
        </div>

        {/* Right Column: Client Settings Panel (Currency, Language, VAT) */}
        <aside
          style={{
            border: "1px solid var(--border)",
            borderRadius: 8,
            background: "#f8fafc",
            padding: 18,
            display: "grid",
            gap: 16,
          }}
        >
          <h3 style={{ margin: 0, fontSize: 15, color: "var(--ui-navy)" }}>Client Settings</h3>

          <Field label="Currency">
            <Select value={f.currencyCode} options={CURRENCIES} onChange={set("currencyCode")} />
          </Field>

          <Field label="Language">
            <Select
              value={f.language}
              options={languageOptions([f.language])}
              onChange={set("language")}
            />
          </Field>

          <div
            style={{
              borderTop: "1px solid var(--border)",
              paddingTop: 14,
              display: "grid",
              gap: 10,
            }}
          >
            <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--text-muted)" }}>
              Tax / VAT Identification
            </div>
            <TextField
              label="Tax ID Label"
              value={f.vatName}
              onChange={set("vatName")}
              placeholder="e.g. VAT, GST, EIN"
            />
            <TextField
              label="Tax / VAT Number"
              value={f.vatNumber}
              onChange={set("vatNumber")}
              placeholder="e.g. GB123456789"
            />
          </div>

          <ClientLatePaymentSettings f={f} setF={setF} />
        </aside>
      </div>
    </FormShell>
  );
}

function storedSecondaryContacts(rows: unknown): SecondaryContact[] {
  if (!Array.isArray(rows)) return [];
  return (rows as Raw[])
    .filter((r) => !r.isPrimary)
    .map((r, i) => ({
      id: String(r.sourceId ?? `contact-${i}`),
      firstName: String(r.firstName ?? ""),
      lastName: String(r.lastName ?? ""),
      email: String(r.email ?? ""),
      phone: String(r.phone ?? r.mobilePhone ?? ""),
    }));
}

function clientValuesToPayload(v: ClientValues): Record<string, unknown> {
  return {
    firstName: v.firstName,
    lastName: v.lastName,
    fname: v.firstName,
    lname: v.lastName,
    organization: v.organization,
    email: v.email,
    phone: v.phone,
    bus_phone: v.phone,
    mob_phone: v.mobilePhone,
    currencyCode: v.currencyCode,
    currency_code: v.currencyCode,
    language: v.language,
    p_street: v.p_street,
    p_street2: v.p_street2,
    p_city: v.p_city,
    p_province: v.p_province,
    p_code: v.p_code,
    p_country: v.p_country,
    s_street: v.shippingSameAsBilling ? v.p_street : v.s_street,
    s_street2: v.shippingSameAsBilling ? v.p_street2 : v.s_street2,
    s_city: v.shippingSameAsBilling ? v.p_city : v.s_city,
    s_province: v.shippingSameAsBilling ? v.p_province : v.s_province,
    s_code: v.shippingSameAsBilling ? v.p_code : v.s_code,
    s_country: v.shippingSameAsBilling ? v.p_country : v.s_country,
    contacts: v.contacts,
    vat_name: v.vatName,
    vat_number: v.vatNumber,
    allow_late_fees: v.allowLateFees,
    late_fee_percent: v.lateFeePercent,
    allow_late_notifications: v.allowLateNotifications,
    allow_email_include_pdf: v.allowEmailIncludePdf,
    note: v.note,
    // [] / null clear the client's own settings, so Settings → Reminders applies.
    ...(v.lateTouched.reminders ? { lateReminders: v.lateReminders ?? [] } : {}),
    ...(v.lateTouched.fee ? { lateFee: v.lateFee } : {}),
  };
}

/** "Send Reminders" and "Charge Late Fees" for one client (FreshBooks: Client Settings). */
function ClientLatePaymentSettings({
  f,
  setF,
}: {
  f: ClientValues;
  setF: React.Dispatch<React.SetStateAction<ClientValues>>;
}) {
  const can = useCanRequest();
  const defaults = useQuery({
    queryKey: ["settings", "reminders"],
    queryFn: async () =>
      normalizeRemindersSettings(await apiGet<Record<string, unknown>>("/api/settings/reminders")),
    enabled: can("GET", "/api/settings/reminders"),
    staleTime: 60_000,
  });
  const mode = (on: boolean) => (on ? "custom" : "default");
  const box = {
    borderTop: "1px solid var(--border)",
    paddingTop: 14,
    display: "grid",
    gap: 10,
  } as const;
  const label = { fontSize: 12.5, fontWeight: 700, color: "var(--text-muted)" } as const;
  return (
    <>
      <div style={box}>
        <div style={label}>Payment Reminders</div>
        <select
          className="select"
          aria-label="Payment reminders for this client"
          value={mode(f.lateReminders !== null)}
          onChange={(e) =>
            setF((s) => ({
              ...s,
              lateReminders:
                e.target.value === "custom"
                  ? reminderSlots(defaults.data?.reminders ?? null)
                  : null,
              lateTouched: { ...s.lateTouched, reminders: true },
            }))
          }
        >
          <option value="default">Use the defaults</option>
          <option value="custom">Set for this client</option>
        </select>
        {f.lateReminders === null ? (
          <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            Settings → Reminders: {summarizeReminders(defaults.data?.reminders)}
          </div>
        ) : null}
        {f.lateReminders !== null ? (
          <>
            <ReminderRowsEditor
              value={f.lateReminders}
              onChange={(v) =>
                setF((s) => ({
                  ...s,
                  lateReminders: v,
                  lateTouched: { ...s.lateTouched, reminders: true },
                }))
              }
            />
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              Saving also updates this client's unpaid invoices.
            </div>
          </>
        ) : null}
      </div>
      <div style={box}>
        <div style={label}>Late Fees</div>
        <select
          className="select"
          aria-label="Late fees for this client"
          value={mode(f.lateFee !== null)}
          onChange={(e) =>
            setF((s) => ({
              ...s,
              lateFee:
                e.target.value === "custom" ? (defaults.data?.lateFee ?? defaultLateFee()) : null,
              lateTouched: { ...s.lateTouched, fee: true },
            }))
          }
        >
          <option value="default">Use the default</option>
          <option value="custom">Set for this client</option>
        </select>
        {f.lateFee === null ? (
          <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
            Settings → Reminders: {summarizeLateFee(defaults.data?.lateFee, f.currencyCode)}
          </div>
        ) : null}
        {f.lateFee !== null ? (
          <>
            <LateFeeEditor
              value={f.lateFee}
              currencyCode={f.currencyCode}
              onChange={(v) =>
                setF((s) => ({ ...s, lateFee: v, lateTouched: { ...s.lateTouched, fee: true } }))
              }
            />
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              Applies to this client's new invoices.
            </div>
          </>
        ) : null}
      </div>
    </>
  );
}

/**
 * A new client's starting values. FreshBooks parity: their currency and language default to the
 * business's (Settings → Business).
 */
export function newClientValues(business: { currency?: string; locale?: string }): ClientValues {
  return {
    ...emptyClient,
    currencyCode: (business.currency || defaultCurrency() || "").toUpperCase(),
    language: normalizeDocumentLanguage(business.locale || defaultLocale()) ?? "en",
  };
}

export function ClientFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const create = useCreateResource<ClientRow>("clients");
  const business = useBusinessProfile();
  // Wait for the business profile, so the form starts in the business currency.
  if (business.isLoading) return <Loading />;
  return (
    <ClientForm
      initial={newClientValues(business)}
      title="New Client"
      saving={create.isPending}
      onCancel={() => navigate({ to: "/clients" })}
      onSubmit={async (v) => {
        const res = await create.mutateAsync(clientValuesToPayload(v));
        toast("Client created", "success");
        const id = res.data?.sourceId;
        if (id) navigate({ to: "/clients/$clientId", params: (p) => ({ ...p, clientId: id }) });
        else navigate({ to: "/clients" });
      }}
    />
  );
}

export function ClientEditPage() {
  const { clientId } = useParams({ from: "/clients/$clientId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<ClientRow>("clients", clientId);
  const update = useUpdateResource<ClientRow>("clients");
  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Client not found"
        error={error}
        onBack={() => navigate({ to: "/clients" })}
        backLabel="Back to clients"
      />
    );
  const c = data.data;
  const raw = (c.rawJson ?? {}) as Raw;
  const initial: ClientValues = {
    firstName: c.firstName ?? String(raw.fname ?? ""),
    lastName: c.lastName ?? String(raw.lname ?? ""),
    organization: c.organization ?? String(raw.organization ?? ""),
    email: c.email ?? String(raw.email ?? ""),
    phone: c.phone ?? String(raw.bus_phone ?? ""),
    mobilePhone: String(raw.mob_phone ?? ""),
    currencyCode: c.currencyCode ?? String(raw.currency_code ?? defaultCurrency()),
    language: c.language || String(raw.language ?? "") || "en",
    p_street: String(raw.p_street ?? ""),
    p_street2: String(raw.p_street2 ?? ""),
    p_city: String(raw.p_city ?? ""),
    p_province: String(raw.p_province ?? ""),
    p_code: String(raw.p_code ?? ""),
    p_country: String(raw.p_country ?? ""),
    shippingSameAsBilling: !raw.s_street && !raw.s_city,
    s_street: String(raw.s_street ?? ""),
    s_street2: String(raw.s_street2 ?? ""),
    s_city: String(raw.s_city ?? ""),
    s_province: String(raw.s_province ?? ""),
    s_code: String(raw.s_code ?? ""),
    s_country: String(raw.s_country ?? ""),
    // Secondary contacts are stored rows (getResource returns them as `contacts`); the primary one is the client itself.
    contacts: storedSecondaryContacts((c as unknown as Raw).contacts),
    vatName: String(raw.vat_name ?? "VAT / Tax ID"),
    vatNumber: String(raw.vat_number ?? ""),
    allowLateFees: Boolean(raw.allow_late_fees),
    lateFeePercent: String(raw.late_fee_percent ?? ""),
    allowLateNotifications: Boolean(raw.allow_late_notifications),
    allowEmailIncludePdf:
      raw.allow_email_include_pdf !== undefined ? Boolean(raw.allow_email_include_pdf) : true,
    note: String(raw.note ?? ""),
    lateReminders: normalizeReminders(c.lateRemindersJson),
    lateFee: normalizeLateFee(c.lateFeeJson),
    lateTouched: { reminders: false, fee: false },
  };
  const back = () => navigate({ to: "/clients/$clientId", params: (p) => ({ ...p, clientId }) });
  return (
    <ClientForm
      initial={initial}
      title={`Edit ${c.organization || c.email || "Client"}`}
      saving={update.isPending}
      onCancel={back}
      onSubmit={async (v) => {
        await update.mutateAsync({ sourceId: clientId, body: clientValuesToPayload(v) });
        toast("Client saved", "success");
        back();
      }}
    />
  );
}

// ============================ Expense Form (receipt upload, multiple taxes, billable + markup) ============================

export type ExpenseTaxEntry = {
  id: string;
  name: string;
  percent: string;
  amount: string;
};

export type ExpenseValues = {
  vendor: string;
  categorySourceId: string;
  date: string;
  description: string;
  amount: string;
  currencyCode: string;
  taxes: ExpenseTaxEntry[];
  billable: boolean;
  clientSourceId: string;
  projectSourceId: string;
  markupPercent: string;
  receiptFileSourceId: string;
  receiptUrl: string;
  receiptFilename: string;
  receiptMediaType: string;
};

const emptyExpense = (today: string): ExpenseValues => ({
  vendor: "",
  categorySourceId: "",
  date: today,
  description: "",
  amount: "",
  currencyCode: defaultCurrency(),
  taxes: [],
  billable: false,
  clientSourceId: "",
  projectSourceId: "",
  markupPercent: "0",
  receiptFileSourceId: "",
  receiptUrl: "",
  receiptFilename: "",
  receiptMediaType: "",
});

/** Expense tax shortcuts come from the user's configured taxes. */
function useTaxPresets(): Array<{ name: string; percent: string; compound: boolean }> {
  const taxes = useResourceList<GenericRow>("taxes");
  return useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ name: string; percent: string; compound: boolean }> = [];
    for (const t of taxes.data ?? []) {
      const raw = (t.rawJson ?? {}) as Raw;
      const name = String(raw.name ?? t.title ?? "").trim();
      const percent = String(amt(raw.amount ?? t.amount ?? 0));
      if (!name || seen.has(`${name}:${percent}`)) continue;
      seen.add(`${name}:${percent}`);
      const compound = Boolean((t as { compound?: unknown }).compound ?? raw.compound);
      out.push({ name, percent, compound });
    }
    return out;
  }, [taxes.data]);
}

/**
 * The expense's taxes with each amount worked out again from its percent on `subtotal` (a tax with
 * no percent keeps the amount typed in). A compound tax goes on the subtotal plus the primary tax.
 */
export function withExpenseTaxAmounts(
  subtotal: number,
  taxes: ExpenseTaxEntry[],
  isCompound: (taxName: string) => boolean,
): ExpenseTaxEntry[] {
  if (!(subtotal > 0)) return taxes;
  const minor = taxesOnAmountMinor(toMinor(subtotal), taxes, isCompound);
  return taxes.map((t, i) =>
    Number(t.percent) > 0 ? { ...t, amount: fromMinor(minor[i]).toFixed(2) } : t,
  );
}

function ExpenseForm({
  initial,
  title,
  saving,
  onSubmit,
  onCancel,
  settings,
  recurring,
  saveLabel = "Save Expense",
}: {
  initial: ExpenseValues;
  title: string;
  saving: boolean;
  onSubmit: (v: ExpenseValues) => void;
  onCancel: () => void;
  /** Extra "Expense Settings" shown under the details (Make Recurring). */
  settings?: ReactNode;
  /**
   * A recurring expense: no Expense Date (the schedule's Next Expense Date sets it) and no receipt
   * (each expense it creates gets its own).
   */
  recurring?: boolean;
  saveLabel?: string;
}) {
  const taxPresets = useTaxPresets();
  const isCompound = useMemo(() => compoundTaxLookup(taxPresets), [taxPresets]);
  const [f, setF] = useState<ExpenseValues>(initial);
  const [uploading, setUploading] = useState(false);
  const toast = useToast();

  const categories = useResourceList<GenericRow>("expenseCategories");
  const projects = useResourceList<GenericRow>("projects");
  const clientOptions = useClientOptions();

  const catOptions: Option[] = useMemo(
    () =>
      (categories.data ?? []).map((c) => ({
        value: c.sourceId,
        label: c.title ?? String((c.rawJson as Raw)?.category ?? c.sourceId),
      })),
    [categories.data],
  );

  const projectOptions: Option[] = useMemo(
    () => [
      { value: "", label: "No specific project" },
      ...(projects.data ?? []).map((p) => ({ value: p.sourceId, label: p.title ?? p.sourceId })),
    ],
    [projects.data],
  );

  const set = <K extends keyof ExpenseValues>(k: K, v: ExpenseValues[K]) =>
    setF((s) => ({ ...s, [k]: v }));

  const addTaxPreset = (preset: { name: string; percent: string }) => {
    const subtotalVal = typedAmount(f.amount) ?? 0;
    setF((s) => ({
      ...s,
      taxes: withExpenseTaxAmounts(
        subtotalVal,
        [
          ...s.taxes,
          {
            id: `tax-${Date.now()}-${s.taxes.length}`,
            name: preset.name,
            percent: preset.percent,
            amount: "0.00",
          },
        ],
        isCompound,
      ),
    }));
  };

  const handleReceiptFileChange = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      // The receipt must be stored in file storage; never fall back to embedding it in the expense row.
      const uploaded = await uploadReceipt(file);
      setF((s) => ({
        ...s,
        receiptFileSourceId: uploaded.fileSourceId,
        receiptUrl: uploaded.url,
        receiptFilename: uploaded.filename,
        receiptMediaType: uploaded.mediaType,
      }));
      toast(`Receipt "${uploaded.filename}" attached`, "success");
    } catch (err) {
      toast(`Couldn't upload the receipt: ${errorMessage(err)}`, "error");
    } finally {
      setUploading(false);
    }
  };

  const receiptHref = safeReceiptUrl(f.receiptUrl);

  const baseAmount = typedAmount(f.amount) ?? 0;
  const totalTax = fromMinor(
    f.taxes.reduce((sum, t) => sum + toMinor(typedAmount(t.amount) ?? 0), 0),
  );
  const grandTotal = fromMinor(toMinor(baseAmount) + toMinor(totalTax));
  const markupPct = Number(f.markupPercent || 0);
  const billableTotal = grandTotal * (1 + markupPct / 100);

  return (
    <FormShell
      title={title}
      onCancel={onCancel}
      onSave={guardSave(toast, () => {
        const problem = expenseProblem(f);
        if (problem) throw new FormProblem(problem);
        return onSubmit(f);
      })}
      saving={saving}
      saveLabel={saveLabel}
    >
      <div className="expense-form-layout">
        {/* Left Column: Expense Details, Multi-Tax, Billable Settings */}
        <div style={{ display: "grid", gap: 20 }}>
          <div className="form-grid">
            <TextField
              label="Merchant / Vendor"
              value={f.vendor}
              onChange={(v) => set("vendor", v)}
              placeholder="e.g. Office supply store"
              required
            />
            <Field label="Category" required>
              <Select
                value={f.categorySourceId}
                options={catOptions}
                onChange={(v) => set("categorySourceId", v)}
                placeholder="Select a category…"
                searchable
              />
            </Field>
            {!recurring && (
              <Field label="Expense Date">
                <DatePicker value={f.date} onChange={(v) => set("date", v)} />
              </Field>
            )}
            <Field label={`Subtotal / Amount (${f.currencyCode})`} required>
              <MoneyInput
                value={f.amount}
                onChange={(v) => {
                  const numAmt = typedAmount(v) ?? 0;
                  setF((s) => ({
                    ...s,
                    amount: v,
                    taxes: withExpenseTaxAmounts(numAmt, s.taxes, isCompound),
                  }));
                }}
                currency={f.currencyCode}
              />
            </Field>
            <Field label="Currency">
              <Select
                value={f.currencyCode}
                options={CURRENCIES}
                onChange={(v) => set("currencyCode", v)}
              />
            </Field>
            <TextField
              label="Description / Notes"
              value={f.description}
              onChange={(v) => set("description", v)}
              placeholder="What was this expense for?"
              full
            />
          </div>

          {/* Multi-Tax Selector Section */}
          <div
            style={{
              padding: 16,
              borderRadius: 8,
              background: "#f8fafc",
              border: "1px solid var(--border)",
              display: "grid",
              gap: 12,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              <span style={{ fontSize: 13, fontWeight: 700, color: "var(--ui-navy)" }}>
                Taxes ({f.taxes.length})
              </span>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {/* An expense keeps up to two taxes (taxName1/taxName2). */}
                {f.taxes.length < 2 &&
                  taxPresets.map((preset) => (
                    <button
                      key={preset.name}
                      type="button"
                      className="btn sm"
                      onClick={() => addTaxPreset(preset)}
                    >
                      + {preset.name} ({preset.percent}%)
                    </button>
                  ))}
              </div>
            </div>

            {f.taxes.length > 0 && (
              <div style={{ display: "grid", gap: 8 }}>
                {f.taxes.map((t, idx) => (
                  <div key={t.id} className="expense-tax-row">
                    <input
                      className="input"
                      placeholder="Tax name (e.g. Sales tax)"
                      value={t.name}
                      onChange={(e) =>
                        setF((s) => ({
                          ...s,
                          taxes: s.taxes.map((item, i) =>
                            i === idx ? { ...item, name: e.target.value } : item,
                          ),
                        }))
                      }
                    />
                    <input
                      className="input"
                      type="number"
                      step="0.01"
                      placeholder="Rate %"
                      value={t.percent}
                      onChange={(e) => {
                        const pct = e.target.value;
                        setF((s) => ({
                          ...s,
                          taxes: withExpenseTaxAmounts(
                            baseAmount,
                            s.taxes.map((item, i) =>
                              i === idx ? { ...item, percent: pct } : item,
                            ),
                            isCompound,
                          ),
                        }));
                      }}
                    />
                    <MoneyInput
                      value={t.amount}
                      currency={f.currencyCode}
                      onChange={(val) =>
                        setF((s) => ({
                          ...s,
                          taxes: s.taxes.map((item, i) =>
                            i === idx ? { ...item, amount: val } : item,
                          ),
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() =>
                        setF((s) => ({
                          ...s,
                          taxes: withExpenseTaxAmounts(
                            baseAmount,
                            s.taxes.filter((_, i) => i !== idx),
                            isCompound,
                          ),
                        }))
                      }
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                borderTop: "1px solid var(--border)",
                paddingTop: 10,
                fontSize: 13.5,
              }}
            >
              <span className="muted">
                Expense Total (incl. {money(totalTax, f.currencyCode)} tax):
              </span>
              <strong style={{ fontSize: 15, color: "var(--ui-navy)" }}>
                {money(grandTotal, f.currencyCode)}
              </strong>
            </div>
          </div>

          {/* Billable to Client / Project & Markup % */}
          <div
            style={{
              padding: 16,
              borderRadius: 8,
              background: "#ffffff",
              border: "1px solid var(--border)",
              display: "grid",
              gap: 14,
            }}
          >
            <Toggle
              checked={f.billable}
              onChange={(v) => set("billable", v)}
              label="Mark as billable to a client or project"
            />
            {f.billable && (
              <div className="form-grid" style={{ paddingTop: 6 }}>
                <Field label="Assign to Client">
                  <Combobox
                    value={f.clientSourceId}
                    options={clientOptions}
                    onChange={(v) => set("clientSourceId", v)}
                    placeholder="Select client…"
                  />
                </Field>
                <Field label="Assign to Project">
                  <Select
                    value={f.projectSourceId}
                    options={projectOptions}
                    onChange={(v) => set("projectSourceId", v)}
                  />
                </Field>
                <TextField
                  label="Markup (%)"
                  value={f.markupPercent}
                  onChange={(v) => set("markupPercent", v)}
                  type="number"
                  placeholder="0"
                />
                <Field label="Billable Amount to Client">
                  <div
                    style={{
                      height: 36,
                      display: "flex",
                      alignItems: "center",
                      padding: "0 12px",
                      background: "#f0fdf4",
                      border: "1px solid #bbf7d0",
                      borderRadius: 6,
                      fontWeight: 700,
                      color: "#15803d",
                    }}
                  >
                    {money(billableTotal, f.currencyCode)}
                  </div>
                </Field>
              </div>
            )}
          </div>

          {settings}
        </div>

        {/* Right Column: Receipt Upload & Live Image/PDF Preview Pane */}
        {recurring ? (
          <aside
            style={{
              border: "1px solid var(--border)",
              borderRadius: 8,
              background: "#f8fafc",
              padding: 18,
              fontSize: 13,
              color: "var(--text-muted)",
              alignSelf: "start",
            }}
          >
            <h3 style={{ margin: "0 0 6px", fontSize: 15, color: "var(--ui-navy)" }}>
              <Paperclip size={15} /> Receipts
            </h3>
            Each expense this creates is saved on its own date. Attach that period's receipt to it
            from the Expenses list.
          </aside>
        ) : (
          <aside
            className="expense-receipt-pane"
            style={{
              border: "1px solid var(--border)",
              borderRadius: 8,
              background: "#f8fafc",
              padding: 18,
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <h3
                style={{
                  margin: 0,
                  fontSize: 15,
                  color: "var(--ui-navy)",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <Paperclip size={15} /> Receipt Attachment
              </h3>
              {f.receiptUrl && (
                <button
                  type="button"
                  className="btn ghost sm"
                  style={{ color: "var(--red)" }}
                  onClick={() =>
                    setF((s) => ({
                      ...s,
                      receiptFileSourceId: "",
                      receiptUrl: "",
                      receiptFilename: "",
                      receiptMediaType: "",
                    }))
                  }
                >
                  Remove
                </button>
              )}
            </div>

            <label
              style={{
                border: "2px dashed #93c5fd",
                borderRadius: 8,
                background: "#f0f7ff",
                padding: "20px 16px",
                textAlign: "center",
                cursor: "pointer",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Upload size={22} style={{ color: "var(--accent)" }} />
              <span style={{ fontWeight: 600, color: "var(--accent)", fontSize: 13.5 }}>
                {uploading
                  ? "Uploading receipt…"
                  : f.receiptFilename
                    ? "Replace Receipt File"
                    : "Upload Receipt Image or PDF"}
              </span>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Supports JPG, PNG, PDF up to 25 MB
              </span>
              <input
                type="file"
                accept="image/*,application/pdf"
                style={{ display: "none" }}
                onChange={(e) => handleReceiptFileChange(e.target.files?.[0])}
              />
            </label>
            <CameraCaptureButton
              onFile={(file) => void handleReceiptFileChange(file)}
              disabled={uploading}
              label={f.receiptFilename ? "Retake photo" : "Take a photo"}
            />

            {f.receiptUrl && !receiptHref ? (
              <div role="alert" style={{ fontSize: 12.5, color: "#b91c1c" }}>
                This receipt link can't be previewed. Upload the file again to replace it.
              </div>
            ) : null}
            {receiptHref ? (
              <div
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  background: "#ffffff",
                  overflow: "hidden",
                  display: "flex",
                  flexDirection: "column",
                }}
              >
                <div
                  style={{
                    padding: "8px 12px",
                    borderBottom: "1px solid var(--border)",
                    fontSize: 12,
                    fontWeight: 600,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    background: "#f1f5f9",
                  }}
                >
                  <span
                    style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  >
                    {f.receiptFilename || "Attached Receipt"}
                  </span>
                  <a
                    href={receiptHref}
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: "var(--accent)", fontWeight: 600, flexShrink: 0 }}
                  >
                    Open ↗
                  </a>
                </div>
                {f.receiptMediaType?.includes("pdf") ||
                f.receiptFilename?.toLowerCase().endsWith(".pdf") ? (
                  <iframe
                    src={receiptHref}
                    title="Receipt PDF Preview"
                    style={{ width: "100%", height: 340, border: 0 }}
                  />
                ) : (
                  <img
                    src={receiptHref}
                    alt="Receipt preview"
                    style={{
                      width: "100%",
                      maxHeight: 360,
                      objectFit: "contain",
                      background: "#f8fafc",
                    }}
                  />
                )}
              </div>
            ) : (
              <div
                style={{
                  padding: "32px 16px",
                  textAlign: "center",
                  color: "var(--text-faint)",
                  fontSize: 12.5,
                  border: "1px dashed var(--border)",
                  borderRadius: 6,
                  background: "#ffffff",
                }}
              >
                <FileText size={28} style={{ opacity: 0.4, marginBottom: 6 }} />
                <div>
                  No receipt attached yet. Upload a photo or PDF to preview it alongside this
                  expense.
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </FormShell>
  );
}

/** What's wrong with an expense form before it is sent, or null. */
function expenseProblem(v: ExpenseValues): string | null {
  if (!v.vendor.trim()) return "Enter the merchant or vendor.";
  if (!v.categorySourceId) return "Choose a category.";
  const amount = typedAmount(v.amount);
  if (amount === null)
    return `Enter the amount as a number, like ${(1250.5).toLocaleString(defaultLocale(), { minimumFractionDigits: 2 })}.`;
  if (amount <= 0) return "The amount must be greater than zero.";
  if (amount >= 1_000_000_000) return "That amount is too large.";
  for (const t of v.taxes) {
    const a = typedAmount(t.amount || "0");
    if (a === null || a < 0) return `Enter the ${t.name || "tax"} amount as a positive number.`;
  }
  const markup = Number(v.markupPercent || 0);
  if (v.billable && (!Number.isFinite(markup) || markup < 0 || markup > 1000))
    return "Markup must be between 0 and 1000%.";
  return null;
}

/**
 * The API body for an expense form. `initialReceipt` is the receipt the expense already had: the
 * receipt is only sent when it changed (a file ID attaches it, null detaches it).
 */
function expenseValuesToPayload(v: ExpenseValues, initialReceipt = ""): Record<string, unknown> {
  const subtotal = typedAmount(v.amount) ?? 0;
  const taxes = v.taxes
    .slice(0, 2)
    .map((t) => ({ ...t, amount: (typedAmount(t.amount || "0") ?? 0).toFixed(2) }));
  // Sum in minor units so 0.1 + 0.2 style float errors never reach the stored total.
  const totalAmt = addMoney(subtotal, ...taxes.map((t) => t.amount));
  const body: Record<string, unknown> = {
    vendor: v.vendor.trim(),
    categorySourceId: v.categorySourceId || null,
    date: v.date,
    notes: v.description,
    amount: totalAmt.toFixed(2),
    // `amount` above is already the total (subtotal + tax), so the server must not add tax again.
    taxInclusive: true,
    currencyCode: v.currencyCode,
    taxName1: taxes[0]?.name ?? null,
    taxPercent1: taxes[0]?.percent || null,
    taxAmount1: taxes[0]?.amount ?? null,
    taxName2: taxes[1]?.name ?? null,
    taxPercent2: taxes[1]?.percent || null,
    taxAmount2: taxes[1]?.amount ?? null,
    billable: v.billable,
    clientSourceId: v.billable ? v.clientSourceId || null : null,
    projectSourceId: v.billable ? v.projectSourceId || null : null,
    markupPercent: v.billable ? Number(v.markupPercent || 0) : 0,
  };
  if (v.receiptFileSourceId !== initialReceipt)
    body.receiptFileSourceId = v.receiptFileSourceId || null;
  return body;
}

/** FreshBooks' "Expense Settings" box: a toggle and, when on, the schedule. */
function RecurringSettingsBox({
  enabled,
  onToggle,
  schedule,
  onScheduleChange,
}: {
  enabled: boolean;
  onToggle?: (v: boolean) => void;
  schedule: ScheduleValues;
  onScheduleChange: (v: ScheduleValues) => void;
}) {
  return (
    <div
      style={{
        padding: 16,
        borderRadius: 8,
        background: "#ffffff",
        border: "1px solid var(--border)",
        display: "grid",
        gap: 14,
      }}
    >
      <span style={{ fontSize: 13, fontWeight: 700, color: "var(--ui-navy)" }}>
        Expense Settings
      </span>
      {onToggle && <Toggle checked={enabled} onChange={onToggle} label="Make Recurring" />}
      {enabled && (
        <>
          <RecurringScheduleFields value={schedule} onChange={onScheduleChange} />
          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            The expense is created on the next expense date (early that morning in your business
            time zone), then again on each date after it.
          </div>
        </>
      )}
    </div>
  );
}

export function ExpenseFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const create = useCreateResource("expenses");
  const createRecurring = useCreateRecurringExpense();
  const today = useToday();
  // "New Recurring Expense" opens this form with ?recurring=1.
  const [recurring, setRecurring] = useState(
    () =>
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("recurring") === "1",
  );
  const [schedule, setSchedule] = useState<ScheduleValues>(() => emptySchedule(today));
  return (
    <ExpenseForm
      initial={emptyExpense(today)}
      title={recurring ? "New Recurring Expense" : "New Expense"}
      saving={create.isPending || createRecurring.isPending}
      recurring={recurring}
      saveLabel={recurring ? "Save Recurring Expense" : "Save Expense"}
      settings={
        <RecurringSettingsBox
          enabled={recurring}
          onToggle={setRecurring}
          schedule={schedule}
          onScheduleChange={setSchedule}
        />
      }
      onCancel={() => navigate({ to: "/expenses" })}
      onSubmit={async (v) => {
        if (recurring) {
          const problem = scheduleProblem(schedule);
          if (problem) throw new FormProblem(problem);
          await createRecurring.mutateAsync({
            ...schedulePayload(schedule),
            template: templateFromExpensePayload(expenseValuesToPayload(v)),
          });
          toast("Recurring expense created", "success");
          navigate({ to: "/recurring-expenses" });
          return;
        }
        await create.mutateAsync(expenseValuesToPayload(v));
        toast("Expense created", "success");
        navigate({ to: "/expenses" });
      }}
    />
  );
}

/** The expense form's values for a recurring expense's stored template. */
function expenseValuesFromTemplate(t: Record<string, unknown>, today: string): ExpenseValues {
  const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
  const taxes: ExpenseTaxEntry[] = [1, 2]
    .filter(
      (n) =>
        t[`taxName${n}`] || Number(t[`taxAmount${n}`] ?? 0) || Number(t[`taxPercent${n}`] ?? 0),
    )
    .map((n) => ({
      id: `tax-${n}`,
      name: str(t[`taxName${n}`]),
      percent: Number(t[`taxPercent${n}`] ?? 0) ? String(Number(t[`taxPercent${n}`])) : "",
      amount: amt(t[`taxAmount${n}`]).toFixed(2),
    }));
  // Stored amounts include tax unless the template says otherwise; the form edits the subtotal.
  const total = amt(t.amount);
  const subtotal =
    t.taxInclusive === false
      ? total
      : fromMinor(toMinor(total) - taxes.reduce((sum, x) => sum + toMinor(amt(x.amount)), 0));
  return {
    ...emptyExpense(today),
    vendor: str(t.vendor),
    categorySourceId: str(t.categorySourceId),
    description: str(t.notes ?? t.description),
    amount: subtotal ? subtotal.toFixed(2) : "",
    currencyCode: str(t.currencyCode) || defaultCurrency(),
    taxes,
    billable: Boolean(t.billable),
    clientSourceId: str(t.clientSourceId),
    projectSourceId: str(t.projectSourceId),
    markupPercent: String(Number(t.markupPercent ?? 0) || 0),
  };
}

export function RecurringExpenseEditPage() {
  const { recurringExpenseId } = useParams({
    from: "/recurring-expenses/$recurringExpenseId/edit",
  });
  const navigate = useNavigate();
  const toast = useToast();
  const today = useToday();
  const { data, isLoading, error } = useRecurringExpense(recurringExpenseId);
  const update = useUpdateRecurringExpense();
  const [schedule, setSchedule] = useState<ScheduleValues | null>(null);
  if (isLoading) return <Loading />;
  if (!data)
    return (
      <NotFoundState
        title="Recurring expense not found"
        error={error}
        onBack={() => navigate({ to: "/recurring-expenses" })}
        backLabel="Back to recurring expenses"
      />
    );
  const current = schedule ?? scheduleFromTemplate(data, today);
  const back = () => navigate({ to: "/recurring-expenses" });
  return (
    <ExpenseForm
      initial={{ ...expenseValuesFromTemplate(data.template ?? {}, today), date: current.nextDate }}
      title="Edit Recurring Expense"
      saving={update.isPending}
      recurring
      saveLabel="Save Recurring Expense"
      settings={<RecurringSettingsBox enabled schedule={current} onScheduleChange={setSchedule} />}
      onCancel={back}
      onSubmit={async (v) => {
        const problem = scheduleProblem(current);
        if (problem) throw new FormProblem(problem);
        await update.mutateAsync({
          sourceId: recurringExpenseId,
          body: {
            ...schedulePayload(current, data.occurrences),
            template: templateFromExpensePayload(expenseValuesToPayload(v)),
          },
        });
        toast("Recurring expense saved. Expenses already created are unchanged.", "success");
        back();
      }}
    />
  );
}

type ExpenseDetail = ExpenseRow & {
  subtotalAmount?: string | null;
  projectSourceId?: string | null;
  clientSourceId?: string | null;
  markupPercent?: string | null;
  taxes?: Array<{
    slot: number;
    taxName: string | null;
    taxPercent: string | null;
    taxAmount: string | null;
  }>;
  attachments?: Array<{ sourceId: string; fileSourceId: string | null; mediaType: string | null }>;
};

export function ExpenseEditPage() {
  const { expenseId } = useParams({ from: "/expenses/$expenseId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<ExpenseDetail>("expenses", expenseId);
  const update = useUpdateResource("expenses");
  const today = useToday();
  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Expense not found"
        error={error}
        onBack={() => navigate({ to: "/expenses" })}
        backLabel="Back to expenses"
      />
    );
  const e = data.data;
  const raw = (e.rawJson ?? {}) as Raw;

  // Taxes come from the stored tax rows; the subtotal is the total minus those taxes.
  const existingTaxes: ExpenseTaxEntry[] = (e.taxes ?? []).map((t) => ({
    id: `tax-${t.slot}`,
    name: t.taxName ?? "",
    percent: t.taxPercent && Number(t.taxPercent) !== 0 ? String(Number(t.taxPercent)) : "",
    amount: amt(t.taxAmount).toFixed(2),
  }));
  const receipt = (e.attachments ?? [])[0];
  const receiptFileSourceId = receipt?.fileSourceId ?? "";

  const initial: ExpenseValues = {
    vendor: e.vendor ?? String(raw.vendor ?? ""),
    categorySourceId: e.categorySourceId ?? e.category_source_id ?? String(raw.categoryid ?? ""),
    date: e.date ?? today,
    description: e.notes ?? String(raw.notes ?? ""),
    amount: String(e.subtotalAmount ?? e.amount ?? ""),
    currencyCode: e.currencyCode ?? e.currency_code ?? defaultCurrency(),
    taxes: existingTaxes,
    billable: Boolean(e.billable ?? raw.billable),
    clientSourceId: e.clientSourceId ?? e.client_source_id ?? "",
    projectSourceId: e.projectSourceId ?? "",
    markupPercent: String(Number(e.markupPercent ?? raw.markup_percent ?? 0) || 0),
    receiptFileSourceId,
    // Older (imported) receipts have no file ID; they are served by attachment ID.
    receiptUrl: receiptFileSourceId
      ? fileContentUrl(receiptFileSourceId)
      : receipt
        ? fileContentUrl(receipt.sourceId)
        : "",
    receiptFilename: receipt ? "Attached receipt" : "",
    receiptMediaType: receipt?.mediaType ?? "",
  };
  const back = () => navigate({ to: "/expenses" });
  return (
    <ExpenseForm
      initial={initial}
      title="Edit Expense"
      saving={update.isPending}
      onCancel={back}
      onSubmit={async (v) => {
        // A legacy receipt without a file ID can't be "kept" by ID: only send a change the user made.
        const unchanged = !receiptFileSourceId && v.receiptUrl === initial.receiptUrl;
        const body = expenseValuesToPayload(
          unchanged ? { ...v, receiptFileSourceId: "" } : v,
          receiptFileSourceId,
        );
        if (!receiptFileSourceId && receipt && !v.receiptUrl) body.receiptFileSourceId = null;
        await update.mutateAsync({ sourceId: expenseId, body });
        toast("Expense saved", "success");
        back();
      }}
    />
  );
}

// ============================ Item / Project / Vendor / Bill ============================

/**
 * Track Inventory, as in FreshBooks (support.freshbooks.com/hc/en-us/articles/360004173612): the
 * count in stock goes down as invoices for the item are sent, and the items list flags it as low on
 * stock at or below the threshold (out of stock at 0).
 */
type StockValues = { track: boolean; inventory: string; threshold: string };
const NO_STOCK: StockValues = { track: false, inventory: "", threshold: "0" };

function stockPayload(v: StockValues) {
  return v.track
    ? { trackInventory: true, inventory: v.inventory.trim() || "0", lowStockThreshold: v.threshold }
    : { trackInventory: false };
}

function StockFields({
  value,
  onChange,
}: {
  value: StockValues;
  onChange: (v: StockValues) => void;
}) {
  return (
    <>
      <Field label="Inventory" full>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            type="checkbox"
            className="ui-checkbox"
            checked={value.track}
            onChange={(e) => onChange({ ...value, track: e.target.checked })}
          />
          <span>Track inventory: sending an invoice for this item reduces its stock</span>
        </label>
      </Field>
      {value.track ? (
        <>
          <TextField
            label="In stock"
            value={value.inventory}
            onChange={(v) => onChange({ ...value, inventory: String(v) })}
            type="number"
          />
          <TextField
            label="Low-stock warning at"
            value={value.threshold}
            onChange={(v) => onChange({ ...value, threshold: String(v) })}
            type="number"
          />
        </>
      ) : null}
    </>
  );
}

export function ItemFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const create = useCreateResource("items");
  const [f, setF] = useState({
    name: "",
    description: "",
    sku: "",
    unit_cost: "",
    taxSourceId: "",
  });
  const [stock, setStock] = useState<StockValues>(NO_STOCK);
  const set = (k: keyof typeof f) => (v: string | boolean) => setF((s) => ({ ...s, [k]: v }));
  const taxesQuery = useResourceList<GenericRow>("taxes");
  const taxOptions: Option[] = [
    { value: "", label: "No tax" },
    ...(taxesQuery.data ?? []).map((t) => {
      const raw = (t.rawJson ?? {}) as Raw;
      return {
        value: t.sourceId,
        label: `${String(raw.name ?? t.title ?? "Tax")} (${amt(raw.amount ?? t.amount)}%)`,
      };
    }),
  ];
  return (
    <FormShell
      title="New Item"
      onCancel={() => navigate({ to: "/items" })}
      onSave={guardSave(toast, async () => {
        if (!f.name.trim()) throw new Error("Enter an item name.");
        await create.mutateAsync({
          ...f,
          ...stockPayload(stock),
          title: f.name,
          type: "item",
          amount: f.unit_cost,
          unit_cost: { amount: f.unit_cost || "0.00", code: defaultCurrency() },
          tax1: f.taxSourceId || 0,
        });
        toast("Item created", "success");
        navigate({ to: "/items" });
      })}
      saving={create.isPending}
    >
      <div className="form-grid">
        <TextField label="Name" value={f.name} onChange={set("name")} required />
        <TextField label="SKU" value={f.sku} onChange={set("sku")} />
        <TextField label="Description" value={f.description} onChange={set("description")} full />
        <Field label="Rate / Unit Cost">
          <MoneyInput
            currency={defaultCurrency()}
            value={f.unit_cost}
            onChange={set("unit_cost")}
          />
        </Field>
        <StockFields value={stock} onChange={setStock} />
        <Field label="Tax">
          {taxOptions.length > 1 ? (
            <Select value={f.taxSourceId} options={taxOptions} onChange={set("taxSourceId")} />
          ) : (
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
              No taxes set up yet. <a href="/settings">Add taxes in Settings</a>.
            </div>
          )}
        </Field>
      </div>
    </FormShell>
  );
}

/** The client's active retainer, which a project can apply its time to (FreshBooks "Apply Time to Retainer"). */
function useClientRetainer(clientId: string): GenericRow | null {
  const retainers = useResourceList<GenericRow>("retainers");
  if (!clientId) return null;
  return (
    (retainers.data ?? []).find(
      (r) =>
        String(r.clientSourceId ?? "") === clientId &&
        Number((r as Raw).visibilityState ?? 0) === 0 &&
        String(r.status ?? "active").toLowerCase() === "active",
    ) ?? null
  );
}

/** "Apply time to retainer" for a project: shown only when its client has an active retainer. */
function ProjectRetainerField({
  retainer,
  checked,
  onChange,
}: {
  retainer: GenericRow | null;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  if (!retainer) return null;
  return (
    <Field label="Retainer" full>
      <Toggle
        checked={checked}
        onChange={onChange}
        label={`Apply time to retainer${retainer.title ? ` (${String(retainer.title)})` : ""}`}
      />
    </Field>
  );
}

type TeamMemberOption = { userSourceId: string; name: string; active: boolean };

/** Active team members, for the project manager picker (roles that can list the team). */
function useProjectManagerOptions(): Option[] | null {
  const can = useCanRequest();
  const allowed = can("GET", "/api/team-members") && can("POST", "/api/resources/projects");
  const q = useQuery({
    queryKey: ["team-members", "project-managers"],
    queryFn: async (): Promise<TeamMemberOption[]> => {
      const res = await fetch("/api/team-members", { credentials: "same-origin" });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<Record<string, unknown>> };
      return (json.data ?? []).map((m) => ({
        userSourceId: String(m.userSourceId ?? ""),
        name:
          String(m.fullName ?? "").trim() ||
          [m.firstName, m.lastName].filter(Boolean).join(" ").trim() ||
          String(m.email ?? ""),
        active: m.active !== false,
      }));
    },
    enabled: allowed,
    staleTime: 60_000,
    meta: { silentError: true },
  });
  if (!allowed) return null;
  return (q.data ?? [])
    .filter((m) => m.active && m.userSourceId)
    .map((m) => ({ value: m.userSourceId, label: m.name || m.userSourceId }));
}

/**
 * Project manager (FreshBooks: one per project; they can edit it and see the team's time) and
 * client access (the invited client sees the project's discussion and files in their account).
 */
function ProjectTeamFields({
  managerId,
  onManager,
  hasClient,
  clientAccess,
  onClientAccess,
}: {
  managerId: string;
  onManager: (v: string) => void;
  hasClient: boolean;
  clientAccess: boolean;
  onClientAccess: (v: boolean) => void;
}) {
  const options = useProjectManagerOptions();
  return (
    <>
      {options ? (
        <Field label="Project Manager">
          <Select
            value={managerId}
            options={[
              { value: "", label: "No project manager" },
              ...options,
              ...(managerId && !options.some((o) => o.value === managerId)
                ? [{ value: managerId, label: "Former team member" }]
                : []),
            ]}
            onChange={onManager}
          />
        </Field>
      ) : null}
      {hasClient ? (
        <Field label="Client Access" full>
          <Toggle
            checked={clientAccess}
            onChange={onClientAccess}
            label="Invite the client: they see this project's discussion and files in their client account"
          />
        </Field>
      ) : null}
    </>
  );
}

export function ProjectFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const create = useCreateResource("projects");
  const clientOptions = useClientOptions();

  const initialProjectType = useMemo(() => {
    if (typeof window === "undefined") return "fixed_price";
    const params = new URLSearchParams(window.location.search);
    const t = (
      params.get("type") ||
      params.get("projectType") ||
      params.get("billingMethod") ||
      ""
    ).toLowerCase();
    if (t.includes("hour")) return "hourly_rate";
    if (t.includes("fix") || t.includes("flat")) return "fixed_price";
    return "fixed_price";
  }, []);

  const [f, setF] = useState({
    title: "",
    client_id: "",
    project_type: initialProjectType,
    billing_method: "project_rate",
    fixed_price: "",
    rate: "",
    budget_hours: "",
    due_date: "",
    description: "",
  });
  const [applyToRetainer, setApplyToRetainer] = useState(false);
  const [managerId, setManagerId] = useState<string | null>(null);
  const [clientAccess, setClientAccess] = useState(false);
  const clientRetainer = useClientRetainer(f.client_id);
  const currentUserId = useCurrentUser().id;

  useEffect(() => {
    setF((prev) => ({ ...prev, project_type: initialProjectType }));
  }, [initialProjectType]);

  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));

  return (
    <FormShell
      title={f.project_type === "hourly_rate" ? "New Hourly Project" : "New Flat Rate Project"}
      onCancel={() => navigate({ to: "/projects" })}
      onSave={guardSave(toast, async () => {
        if (!f.title.trim()) throw new Error("Enter a project name.");
        const flat = f.project_type === "fixed_price";
        await create.mutateAsync({
          title: f.title.trim(),
          description: f.description,
          dueDate: f.due_date || null,
          projectType: f.project_type,
          billingMethod: flat ? "project_rate" : f.billing_method,
          ...(flat ? { fixedPrice: f.fixed_price || "0" } : { rate: f.rate || "0" }),
          budgetHours: f.budget_hours || null,
          clientSourceId: f.client_id || null,
          retainerId: clientRetainer && applyToRetainer ? clientRetainer.sourceId : null,
          // Left alone, the server makes whoever creates the project its manager.
          ...(managerId !== null ? { projectManagerId: managerId || null } : {}),
          clientAccess: Boolean(f.client_id) && clientAccess,
        });
        toast("Project created", "success");
        navigate({ to: "/projects" });
      })}
      saving={create.isPending}
    >
      <div className="form-grid">
        <TextField
          label="Project Name"
          value={f.title}
          onChange={(v) => set("title", v)}
          required
          full
          placeholder="e.g. Website redesign"
        />
        <Field label="Client">
          <Combobox
            value={f.client_id}
            options={[{ value: "", label: "Internal Project (No Client)" }, ...clientOptions]}
            onChange={(v) => set("client_id", v)}
            placeholder="Internal Project"
          />
        </Field>
        <Field label="Project Type">
          <Select
            value={f.project_type}
            options={[
              { value: "fixed_price", label: "Flat Rate Project" },
              { value: "hourly_rate", label: "Hourly Project" },
            ]}
            onChange={(v) => set("project_type", v)}
          />
        </Field>
        {f.project_type === "fixed_price" ? (
          <Field label={`Flat Rate Amount (${defaultCurrency()})`}>
            <MoneyInput
              currency={defaultCurrency()}
              value={f.fixed_price}
              onChange={(v) => set("fixed_price", v)}
            />
          </Field>
        ) : (
          <>
            <Field label="Bill Time At">
              <Select
                value={f.billing_method}
                options={BILLING_METHODS.map((b) => ({ value: b.value, label: b.label }))}
                onChange={(v) => set("billing_method", v)}
              />
            </Field>
            <Field label={`Project Rate (${defaultCurrency()} / hr)`}>
              <MoneyInput
                currency={defaultCurrency()}
                value={f.rate}
                onChange={(v) => set("rate", v)}
              />
            </Field>
          </>
        )}
        <TextField
          label="Estimated Hours Budget"
          value={f.budget_hours}
          onChange={(v) => set("budget_hours", v)}
          type="number"
          placeholder="e.g. 40"
        />
        <Field label="End / Due Date">
          <DatePicker value={f.due_date} onChange={(v) => set("due_date", v)} />
        </Field>
        <TextField
          label="Project Scope & Description"
          value={f.description}
          onChange={(v) => set("description", v)}
          full
        />
        <ProjectTeamFields
          managerId={managerId ?? currentUserId}
          onManager={setManagerId}
          hasClient={Boolean(f.client_id)}
          clientAccess={clientAccess}
          onClientAccess={setClientAccess}
        />
        <ProjectRetainerField
          retainer={clientRetainer}
          checked={applyToRetainer}
          onChange={setApplyToRetainer}
        />
      </div>
    </FormShell>
  );
}

export function VendorFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const create = useCreateResource("billVendors");
  const [f, setF] = useState({
    name: "",
    contactName: "",
    email: "",
    phone: "",
    website: "",
    currencyCode: defaultCurrency(),
    accountNumber: "",
  });
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));
  return (
    <FormShell
      title="New Vendor"
      onCancel={() => navigate({ to: "/vendors" })}
      onSave={guardSave(toast, async () => {
        if (!f.name.trim()) throw new FormProblem("Enter the vendor name.");
        await create.mutateAsync({
          ...f,
          name: f.name.trim(),
          vendor_name: f.name.trim(),
          title: f.name.trim(),
          status: "active",
        });
        toast("Vendor created", "success");
        navigate({ to: "/vendors" });
      })}
      saving={create.isPending}
    >
      <div className="form-grid">
        <TextField label="Vendor Name" value={f.name} onChange={set("name")} required full />
        <TextField
          label="Primary Contact Name"
          value={f.contactName}
          onChange={set("contactName")}
        />
        <TextField label="Email" value={f.email} onChange={set("email")} type="email" />
        <TextField label="Phone" value={f.phone} onChange={set("phone")} />
        <TextField
          label="Website"
          value={f.website}
          onChange={set("website")}
          placeholder="https://"
        />
        <TextField label="Account Number" value={f.accountNumber} onChange={set("accountNumber")} />
        <Field label="Default Currency">
          <Select value={f.currencyCode} options={CURRENCIES} onChange={set("currencyCode")} />
        </Field>
      </div>
    </FormShell>
  );
}

export function ProjectEditPage() {
  const { projectId } = useParams({ from: "/projects/$projectId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<GenericRow>("projects", projectId);
  const update = useUpdateResource("projects");
  const clientOptions = useClientOptions();
  const [f, setF] = useState({
    title: "",
    description: "",
    client_id: "",
    project_type: "fixed_price",
    billing_method: "project_rate",
    fixed_price: "",
    rate: "",
    budget_hours: "",
    due_date: "",
  });
  const [applyToRetainer, setApplyToRetainer] = useState(false);
  const [managerId, setManagerId] = useState("");
  const [clientAccess, setClientAccess] = useState(false);
  const clientRetainer = useClientRetainer(f.client_id);
  const [ready, setReady] = useState(false);
  if (data?.data && !ready) {
    const row = data.data as GenericRow & {
      projectType?: string | null;
      billingMethod?: string | null;
      fixedPriceAmount?: string | null;
      flatRate?: string | null;
      rateAmount?: string | null;
      budget?: string | null;
      description?: string | null;
      retainerId?: string | null;
      projectManagerId?: string | null;
      clientAccess?: boolean | null;
    };
    const r = (row.rawJson ?? {}) as Raw;
    const budgetSec = amt(row.budget ?? r.budget);
    setF({
      title: row.title ?? String(r.title ?? ""),
      description: String(row.description ?? r.description ?? ""),
      client_id: String(row.clientSourceId ?? r.client_id ?? ""),
      project_type: String(row.projectType ?? r.project_type ?? "hourly_rate"),
      billing_method: normalizeBillingMethod(
        row.billingMethod ?? (r.billing_method as string | undefined),
      ),
      fixed_price: String(amt(row.fixedPriceAmount ?? row.flatRate ?? r.fixed_price)),
      rate: row.rateAmount != null || r.rate != null ? String(amt(row.rateAmount ?? r.rate)) : "",
      budget_hours: budgetSec > 0 ? String(Math.round((budgetSec / 3600) * 100) / 100) : "",
      due_date: String(r.due_date ?? data.data.dueDate ?? ""),
    });
    setApplyToRetainer(Boolean(row.retainerId));
    setManagerId(String(row.projectManagerId ?? ""));
    setClientAccess(Boolean(row.clientAccess));
    setReady(true);
  }
  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Project not found"
        error={error}
        onBack={() => navigate({ to: "/projects" })}
        backLabel="Back to projects"
      />
    );
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));
  const back = () => navigate({ to: "/projects/$projectId", params: (p) => ({ ...p, projectId }) });
  return (
    <FormShell
      title={`Edit ${f.title || "Project"}`}
      onCancel={back}
      onSave={guardSave(toast, async () => {
        if (!f.title.trim()) throw new Error("Enter a project name.");
        const flat = f.project_type === "fixed_price";
        await update.mutateAsync({
          sourceId: projectId,
          body: {
            title: f.title.trim(),
            description: f.description,
            clientSourceId: f.client_id || null,
            dueDate: f.due_date || null,
            projectType: f.project_type,
            ...(flat
              ? { fixedPrice: f.fixed_price || "0" }
              : { rate: f.rate || "0", billingMethod: f.billing_method }),
            budgetHours: f.budget_hours || null,
            retainerId: clientRetainer && applyToRetainer ? clientRetainer.sourceId : null,
            projectManagerId: managerId || null,
            clientAccess: Boolean(f.client_id) && clientAccess,
          },
        });
        toast("Project saved", "success");
        back();
      })}
      saving={update.isPending}
    >
      <div className="form-grid">
        <TextField label="Project Name" value={f.title} onChange={set("title")} required full />
        <Field label="Client">
          <Combobox
            value={f.client_id}
            options={[{ value: "", label: "Internal Project (No Client)" }, ...clientOptions]}
            onChange={set("client_id")}
            placeholder="Internal Project"
          />
        </Field>
        <Field label="Project Type">
          <Select
            value={f.project_type}
            options={[
              { value: "fixed_price", label: "Flat Rate" },
              { value: "hourly_rate", label: "Hourly" },
            ]}
            onChange={set("project_type")}
          />
        </Field>
        {f.project_type === "fixed_price" ? (
          <Field label="Flat Rate Amount">
            <MoneyInput
              currency={defaultCurrency()}
              value={f.fixed_price}
              onChange={set("fixed_price")}
            />
          </Field>
        ) : (
          <>
            <Field label="Bill Time At">
              <Select
                value={f.billing_method}
                options={BILLING_METHODS.map((b) => ({ value: b.value, label: b.label }))}
                onChange={set("billing_method")}
              />
            </Field>
            <Field label="Project Rate (per hour)">
              <MoneyInput currency={defaultCurrency()} value={f.rate} onChange={set("rate")} />
            </Field>
          </>
        )}
        <TextField
          label="Estimated Hours Budget"
          value={f.budget_hours}
          onChange={set("budget_hours")}
          type="number"
          placeholder="e.g. 40"
        />
        <Field label="Due Date">
          <DatePicker value={f.due_date} onChange={set("due_date")} />
        </Field>
        <TextField label="Description" value={f.description} onChange={set("description")} full />
        <ProjectTeamFields
          managerId={managerId}
          onManager={setManagerId}
          hasClient={Boolean(f.client_id)}
          clientAccess={clientAccess}
          onClientAccess={setClientAccess}
        />
        <ProjectRetainerField
          retainer={clientRetainer}
          checked={applyToRetainer}
          onChange={setApplyToRetainer}
        />
      </div>
    </FormShell>
  );
}

export function ItemEditPage() {
  const { itemId } = useParams({ from: "/items/$itemId/edit" });
  const navigate = useNavigate();
  const toast = useToast();
  const { data, isLoading, error } = useResource<GenericRow>("items", itemId);
  const update = useUpdateResource("items");
  const [f, setF] = useState({
    name: "",
    description: "",
    sku: "",
    unit_cost: "",
    taxSourceId: "",
  });
  const [stock, setStock] = useState<StockValues>(NO_STOCK);
  const [ready, setReady] = useState(false);
  const taxesQuery = useResourceList<GenericRow>("taxes");
  const taxOptions: Option[] = [
    { value: "", label: "No tax" },
    ...(taxesQuery.data ?? []).map((t) => {
      const raw = (t.rawJson ?? {}) as Raw;
      return {
        value: t.sourceId,
        label: `${String(raw.name ?? t.title ?? "Tax")} (${amt(raw.amount ?? t.amount)}%)`,
      };
    }),
  ];
  if (data?.data && !ready) {
    const r = (data.data.rawJson ?? {}) as Raw;
    const tax1 = String(
      (data.data as { tax1SourceId?: string | null }).tax1SourceId ?? r.tax1 ?? "",
    );
    setF({
      name: String(r.name ?? data.data.title ?? ""),
      description: String(r.description ?? ""),
      sku: String(r.sku ?? ""),
      unit_cost: String(amt(r.unit_cost ?? data.data.amount)),
      taxSourceId: tax1 && tax1 !== "0" ? tax1 : "",
    });
    const inventory = (data.data as { inventory?: string | null }).inventory;
    setStock({
      track: inventory !== null && inventory !== undefined && String(inventory).trim() !== "",
      inventory: String(inventory ?? ""),
      threshold: String(
        (data.data as { lowStockThreshold?: string }).lowStockThreshold ??
          r.low_stock_threshold ??
          "0",
      ),
    });
    setReady(true);
  }
  if (isLoading) return <Loading />;
  if (!data?.data)
    return (
      <NotFoundState
        title="Item not found"
        error={error}
        onBack={() => navigate({ to: "/items" })}
        backLabel="Back to items"
      />
    );
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));
  return (
    <FormShell
      title={`Edit ${f.name || "Item"}`}
      onCancel={() => navigate({ to: "/items" })}
      onSave={guardSave(toast, async () => {
        if (!f.name.trim()) throw new Error("Enter an item name.");
        const { taxSourceId, ...rest } = f;
        await update.mutateAsync({
          sourceId: itemId,
          body: {
            ...rest,
            ...stockPayload(stock),
            title: f.name,
            amount: f.unit_cost,
            unit_cost: { amount: f.unit_cost, code: defaultCurrency() },
            tax1SourceId: taxSourceId || "0",
          },
        });
        toast("Item saved", "success");
        navigate({ to: "/items" });
      })}
      saving={update.isPending}
    >
      <div className="form-grid">
        <TextField label="Name" value={f.name} onChange={set("name")} required />
        <TextField label="SKU" value={f.sku} onChange={set("sku")} />
        <TextField label="Description" value={f.description} onChange={set("description")} full />
        <Field label="Rate / Unit Cost">
          <MoneyInput
            currency={defaultCurrency()}
            value={f.unit_cost}
            onChange={set("unit_cost")}
          />
        </Field>
        <StockFields value={stock} onChange={setStock} />
        <Field label="Tax">
          {taxOptions.length > 1 ? (
            <Select value={f.taxSourceId} options={taxOptions} onChange={set("taxSourceId")} />
          ) : (
            <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
              No taxes set up yet. <a href="/settings">Add taxes in Settings</a>.
            </div>
          )}
        </Field>
      </div>
    </FormShell>
  );
}

export function BillFormPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const create = useCreateResource("bills");
  const vendors = useResourceList<GenericRow>("billVendors");
  const vendorOptions: Option[] = (vendors.data ?? []).map((v) => ({
    value: v.sourceId,
    label: v.title ?? v.sourceId,
  }));
  const today = useToday();
  const [f, setF] = useState({
    vendor: "",
    billNumber: "",
    issueDate: today,
    dueDate: "",
    amount: "",
    currencyCode: defaultCurrency(),
    notes: "",
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));
  return (
    <FormShell
      title="New Bill"
      onCancel={() => navigate({ to: "/bills" })}
      onSave={guardSave(toast, async () => {
        if (!f.vendor) throw new FormProblem("Choose the vendor for this bill.");
        const amount = typedAmount(f.amount);
        if (amount === null) throw new FormProblem("Enter the bill amount as a number.");
        if (amount <= 0) throw new FormProblem("The bill amount must be greater than zero.");
        if (f.dueDate && f.issueDate && f.dueDate < f.issueDate)
          throw new FormProblem("The due date can't be before the issue date.");
        const { vendor, ...rest } = f;
        await create.mutateAsync({
          ...rest,
          vendorSourceId: vendor,
          amount: amount.toFixed(2),
          title: f.billNumber || "Bill",
          status: "unpaid",
        });
        toast("Bill created", "success");
        navigate({ to: "/bills" });
      })}
      saving={create.isPending}
    >
      <div className="form-grid">
        <Field label="Vendor" required>
          <Combobox
            value={f.vendor}
            options={vendorOptions}
            onChange={(v) => {
              // A vendor's default currency becomes the bill's currency.
              const cur = (vendors.data ?? []).find((x) => x.sourceId === v)?.rawJson
                ?.currency_code;
              setF((s) => ({
                ...s,
                vendor: v,
                ...(typeof cur === "string" && cur ? { currencyCode: cur } : {}),
              }));
            }}
            placeholder="Select a vendor…"
            createLabel="Create a vendor"
            onCreate={() => navigate({ to: "/vendors/new" })}
          />
        </Field>
        <TextField
          label="Bill Number"
          value={f.billNumber}
          onChange={(v) => set("billNumber", v)}
        />
        <Field label="Issue Date">
          <DatePicker value={f.issueDate} onChange={(v) => set("issueDate", v)} />
        </Field>
        <Field label="Due Date">
          <DatePicker value={f.dueDate} onChange={(v) => set("dueDate", v)} />
        </Field>
        <Field label={`Amount (${f.currencyCode})`} required>
          <MoneyInput
            value={f.amount}
            onChange={(v) => set("amount", v)}
            currency={f.currencyCode}
          />
        </Field>
        <Field label="Currency">
          <Select
            value={f.currencyCode}
            options={CURRENCIES}
            onChange={(v) => set("currencyCode", v)}
          />
        </Field>
        <TextField label="Notes" value={f.notes} onChange={(v) => set("notes", v)} full />
      </div>
    </FormShell>
  );
}

// ============================ Shared Modals ============================

export function TeamMemberModal({ onClose }: { onClose: () => void }) {
  const create = useCreateResource("businessMemberships");
  const toast = useToast();
  const [f, setF] = useState({ name: "", email: "", role: "Employee" });
  const set = (k: keyof typeof f) => (v: string) => setF((s) => ({ ...s, [k]: v }));
  const save = guardSave(toast, async () => {
    await create.mutateAsync({ title: f.name, role: f.role, email: f.email, status: "active" });
    toast("Team member invited", "success");
    onClose();
  });
  return (
    <Modal
      title="Add Team Member"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={create.isPending}>
            Send Invite
          </button>
        </>
      }
    >
      <TextField label="Name" value={f.name} onChange={set("name")} />
      <TextField label="Email" value={f.email} onChange={set("email")} type="email" />
      <Field label="Role">
        <Select
          value={f.role}
          options={["Admin", "Manager", "Employee", "Contractor", "Accountant"].map((r) => ({
            value: r,
            label: r,
          }))}
          onChange={set("role")}
        />
      </Field>
    </Modal>
  );
}

export const PAYMENT_METHODS: Option[] = [
  "Check",
  "Cash",
  "Credit Card",
  "Bank Transfer",
  "PayPal",
  "Stripe",
  "ACH",
  "Credit Note",
  "Other",
].map((m) => ({ value: m, label: m }));

/** Returns an error message for an invalid payment amount, or null. Overpayment needs confirmation. */
function validatePaymentAmount(
  amount: string,
  outstanding: number,
  currency?: string,
): string | null {
  const n = Number(amount);
  if (!amount.trim() || !Number.isFinite(n) || n <= 0)
    return "Enter a payment amount greater than zero.";
  if (outstanding > 0 && n > outstanding + 0.0001) {
    const ok = window.confirm(
      `This payment (${money(n, currency)}) is more than the ${money(outstanding, currency)} outstanding. Record it anyway?`,
    );
    if (!ok) return "Payment not recorded.";
  }
  return null;
}

/**
 * FreshBooks' "Send client a payment notification email" box: the server emails the client a receipt
 * with the amount and the balance left (src/server/notifications). Off by default.
 */
function PaymentNotificationCheckbox({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        fontSize: 13.5,
        cursor: "pointer",
        marginTop: 4,
      }}
    >
      <input
        type="checkbox"
        className="ui-checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>Send client a payment notification email</span>
    </label>
  );
}

export function AddPaymentPickerModal({ onClose }: { onClose: () => void }) {
  const create = useCreateResource("payments");
  const toast = useToast();
  const invoices = useResourceList<InvoiceRow>("invoices");
  const outstanding = (invoices.data ?? []).filter((i) => Number(i.outstanding ?? 0) > 0);
  const options: Option[] = outstanding.map((i) => ({
    value: i.sourceId,
    label: `${i.invoiceNumber ?? i.sourceId} — ${money(i.outstanding, i.currencyCode ?? defaultCurrency())} due`,
  }));
  const [invoiceId, setInvoice] = useState("");
  const [amount, setAmount] = useState("");
  const today = useToday();
  const [date, setDate] = useState(today);
  useEffect(() => setDate(today), [today]);
  const [type, setType] = useState("Bank Transfer");
  const [notes, setNotes] = useState("");
  const [notifyClient, setNotifyClient] = useState(false);
  const sel = outstanding.find((i) => i.sourceId === invoiceId);
  const save = async () => {
    if (!invoiceId) {
      toast("Select an invoice", "error");
      return;
    }
    const error = validatePaymentAmount(
      amount,
      Number(sel?.outstanding ?? 0),
      sel?.currencyCode ?? undefined,
    );
    if (error) {
      toast(error, "error");
      return;
    }
    try {
      // The server recomputes the invoice's paid/outstanding/status from its payments.
      await create.mutateAsync({
        invoiceSourceId: invoiceId,
        clientSourceId: sel?.clientSourceId,
        amount: Number(amount).toFixed(2),
        date,
        type,
        note: notes,
        currencyCode: sel?.currencyCode || defaultCurrency(),
        sendClientNotification: notifyClient,
      });
      toast("Payment recorded", "success");
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't record the payment", "error");
    }
  };
  return (
    <Modal
      title="Add a Payment"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={create.isPending}>
            Add Payment
          </button>
        </>
      }
    >
      <Field label="Invoice">
        <Combobox
          value={invoiceId}
          options={options}
          onChange={(v) => {
            setInvoice(v);
            const inv = outstanding.find((i) => i.sourceId === v);
            setAmount(String(inv?.outstanding ?? ""));
          }}
          placeholder="Select an outstanding invoice…"
        />
      </Field>
      <Field label="Date">
        <DatePicker value={date} onChange={setDate} />
      </Field>
      <Field label="Amount">
        <MoneyInput
          value={amount}
          onChange={setAmount}
          currency={sel?.currencyCode ?? defaultCurrency()}
        />
      </Field>
      <Field label="Payment Method">
        <Select value={type} options={PAYMENT_METHODS} onChange={setType} />
      </Field>
      <TextField
        label="Notes"
        value={notes}
        onChange={setNotes}
        placeholder="Optional reference or check number"
      />
      <PaymentNotificationCheckbox checked={notifyClient} onChange={setNotifyClient} />
    </Modal>
  );
}

export function TimeEntryModal({ onClose }: { onClose: () => void }) {
  const create = useCreateResource("timeEntries");
  const toast = useToast();
  const projects = useResourceList<GenericRow>("projects");
  const projectOptions: Option[] = [
    { value: "", label: "No project" },
    ...(projects.data ?? []).map((p) => ({ value: p.sourceId, label: p.title ?? p.sourceId })),
  ];
  const [project_id, setProject] = useState("");
  const [hours, setHours] = useState("1");
  const [note, setNote] = useState("");
  const today = useToday();
  const [date, setDate] = useState(today);
  const save = guardSave(toast, async () => {
    await create.mutateAsync({
      title: note || "Time entry",
      project_id,
      note,
      duration: Math.round(Number(hours || 0) * 3600),
      started_at: date,
      billable: true,
      type: "time",
    });
    toast("Time logged", "success");
    onClose();
  });
  return (
    <Modal
      title="Log Time"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={create.isPending}>
            {create.isPending ? "Saving…" : "Log Time"}
          </button>
        </>
      }
    >
      <Field label="Project">
        <Select value={project_id} options={projectOptions} onChange={setProject} />
      </Field>
      <Field label="Date">
        <DatePicker value={date} onChange={setDate} />
      </Field>
      <TextField label="Hours" value={hours} onChange={setHours} type="number" />
      <Field label="Note">
        <textarea className="input" value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </Modal>
  );
}

export function AssignProjectModal({
  current,
  onAssign,
  onClose,
}: {
  current?: string;
  onAssign: (projectId: string) => void | Promise<void>;
  onClose: () => void;
}) {
  const projects = useResourceList<GenericRow>("projects");
  const options: Option[] = [
    { value: "", label: "No project" },
    ...(projects.data ?? []).map((p) => ({ value: p.sourceId, label: p.title ?? p.sourceId })),
  ];
  const [project, setProject] = useState(current ?? "");
  return (
    <Modal
      title="Assign to Project"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={() => onAssign(project)}>
            Assign
          </button>
        </>
      }
    >
      <Field label="Project">
        <Select value={project} options={options} onChange={setProject} />
      </Field>
    </Modal>
  );
}

export function HistoryModal({
  events,
  onClose,
}: {
  events: Array<{ when: string; text: string }>;
  onClose: () => void;
}) {
  return (
    <Modal
      title="History & Audit Log"
      onClose={onClose}
      footer={
        <button className="btn primary" onClick={onClose}>
          Close
        </button>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 0 }}>
        {events.length === 0 && <p className="muted">No history yet.</p>}
        {events.map((e, i) => (
          <div
            key={i}
            style={{
              display: "flex",
              gap: 12,
              padding: "10px 0",
              borderBottom: i < events.length - 1 ? "1px solid var(--border)" : 0,
            }}
          >
            <div
              style={{
                width: 8,
                height: 8,
                borderRadius: 4,
                background: "var(--accent)",
                marginTop: 5,
                flex: "none",
              }}
            />
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>{e.text}</div>
              <div className="faint" style={{ fontSize: 12 }}>
                {e.when}
              </div>
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}

export function PaymentModal({
  invoiceSourceId,
  clientSourceId,
  currency,
  outstanding,
  onClose,
}: {
  invoiceSourceId: string;
  clientSourceId: string | null;
  currency: string;
  outstanding: number;
  onClose: () => void;
}) {
  const create = useCreateResource("payments");
  const qc = useQueryClient();
  const toast = useToast();
  const [amount, setAmount] = useState(outstanding > 0 ? outstanding.toFixed(2) : "");
  const today = useToday();
  const [date, setDate] = useState(today);
  useEffect(() => setDate(today), [today]);
  const [type, setType] = useState("Bank Transfer");
  const [notes, setNotes] = useState("");
  const [notifyClient, setNotifyClient] = useState(false);
  // Payments above what is still owed become credit on the client's account (an Overpayment credit):
  // say so first, as the Payments page does.
  const excessCents = toMinor(Number(amount) || 0) - toMinor(Math.max(0, outstanding));
  // The client's credit in this currency can pay the invoice instead, in one click.
  const creditsQuery = useResourceList<GenericRow>("creditNotes");
  const credits = availableCredits(creditsQuery.data ?? [], clientSourceId, currency);
  const creditCents = credits.reduce((acc, c) => acc + creditRemainingCents(c), 0);
  const outstandingCents = toMinor(Math.max(0, outstanding));
  const applicableCents = Math.min(creditCents, outstandingCents);
  const [applying, setApplying] = useState(false);
  const applyCredit = async () => {
    setApplying(true);
    try {
      const applied = await applyCreditsToInvoice(invoiceSourceId, credits, outstandingCents);
      qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] });
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      qc.invalidateQueries({ queryKey: ["resources", "payments"] });
      qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] });
      qc.invalidateQueries({ queryKey: ["resources", "clients"] });
      toast(`Applied ${money(fromMinor(applied), currency)} of credit`, "success");
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't apply the credit", "error");
    } finally {
      setApplying(false);
    }
  };
  const save = async () => {
    const error = validatePaymentAmount(amount, outstanding, currency);
    if (error) {
      toast(error, "error");
      return;
    }
    // validatePaymentAmount confirms a payment above a balance; an invoice with nothing owed needs its own.
    if (excessCents > 0 && outstanding <= 0) {
      const ok = window.confirm(
        `Nothing is owed on this invoice. Record ${money(Number(amount), currency)} as an overpayment? It becomes credit for the client.`,
      );
      if (!ok) return;
    }
    try {
      // The server recomputes the invoice's paid/outstanding/status from its payments.
      await create.mutateAsync({
        invoiceSourceId,
        clientSourceId,
        amount: Number(amount).toFixed(2),
        date,
        type,
        note: notes,
        currencyCode: currency,
        sendClientNotification: notifyClient,
      });
      qc.invalidateQueries({ queryKey: ["resource", "invoices", invoiceSourceId] });
      qc.invalidateQueries({ queryKey: ["resources", "invoices"] });
      qc.invalidateQueries({ queryKey: ["resources", "payments"] });
      qc.invalidateQueries({ queryKey: ["resources", "creditNotes"] });
      qc.invalidateQueries({ queryKey: ["resources", "clients"] });
      toast(
        excessCents > 0
          ? `Payment recorded. ${money(fromMinor(excessCents), currency)} added to the client's credit.`
          : "Payment recorded",
        "success",
      );
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't record the payment", "error");
    }
  };
  return (
    <Modal
      title="Add a Payment"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={create.isPending}>
            {create.isPending ? "Saving…" : "Add Payment"}
          </button>
        </>
      }
    >
      {applicableCents > 0 ? (
        <div className="credit-offer" role="status">
          <span>
            This client has <strong>{money(fromMinor(creditCents), currency)}</strong> of credit
            available.
          </span>
          <button type="button" className="btn sm" onClick={applyCredit} disabled={applying}>
            {applying ? "Applying…" : `Apply ${money(fromMinor(applicableCents), currency)} credit`}
          </button>
        </div>
      ) : null}
      <Field label="Payment Date">
        <DatePicker value={date} onChange={setDate} />
      </Field>
      <Field label={`Payment Amount (${currency})`}>
        <MoneyInput value={amount} onChange={setAmount} currency={currency} />
      </Field>
      {excessCents > 0 ? (
        <p role="alert" style={{ margin: "-4px 0 12px", fontSize: 13, color: "#b45309" }}>
          This is {money(fromMinor(excessCents), currency)} more than the{" "}
          {money(outstanding, currency)} still owed. The extra{" "}
          {money(fromMinor(excessCents), currency)} becomes credit on the client's account.
        </p>
      ) : null}
      <Field label="Payment Method">
        <Select value={type} options={PAYMENT_METHODS} onChange={setType} />
      </Field>
      <TextField
        label="Notes / Reference"
        value={notes}
        onChange={setNotes}
        placeholder="e.g. Wire confirmation #"
      />
      <PaymentNotificationCheckbox checked={notifyClient} onChange={setNotifyClient} />
    </Modal>
  );
}
