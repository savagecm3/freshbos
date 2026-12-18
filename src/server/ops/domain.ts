/**
 * The domain ops (resources, dashboard, reports, documents, expenses, files, banking, emails,
 * notifications, apps), registered in ./index.ts with one spread.
 */
import * as activity from "./domain-activity";
import * as ai from "./domain-ai";
import * as banking from "./domain-banking";
import * as attachments from "./document-attachments";
import * as expenses from "./domain-expenses";
import * as expenseDrafts from "./domain-expense-drafts";
import * as recurringExpenses from "./domain-recurring-expenses";
import * as files from "./domain-files";
import * as mileage from "./domain-mileage";
import * as receipts from "./domain-receipts";
import * as reconciliation from "./domain-reconciliation";
import * as reporting from "./domain-reporting";
import * as resources from "./domain-resources";
import * as paymentRefunds from "./payment-refunds";
import * as savedCards from "./saved-cards";
import * as taxPayments from "./domain-tax-payments";
import * as virtualTerminal from "./virtual-terminal";

export const domainOps = {
  "resources.list": resources.list,
  "resources.get": resources.get,
  "resources.create": resources.create,
  "resources.update": resources.update,
  "resources.delete": resources.remove,
  "resources.action": resources.action,
  "resources.history": resources.history,

  "dashboard.summary": reporting.dashboard,
  "reports.run": reporting.report,
  "documents.invoice": reporting.invoiceDocument,
  "documents.estimate": reporting.estimateDocument,
  "documents.clientStatement": reporting.clientStatement,

  "clients.savedCard": savedCards.get,
  "clients.removeSavedCard": savedCards.remove,
  "invoices.autoPay": savedCards.autoPay,
  "invoices.retryAutoPay": savedCards.retryAutoPay,
  "invoices.chargeInfo": virtualTerminal.info,
  "invoices.chargeCard": virtualTerminal.create,
  "invoices.chargeConfirm": virtualTerminal.confirm,

  "payments.refundInfo": paymentRefunds.get,
  "payments.refund": paymentRefunds.create,

  "emails.list": activity.listEmails,
  "emails.templates": activity.emailTemplates,
  "emails.send": activity.sendEmailOp,
  "notifications.list": activity.listNotifications,
  "notifications.markRead": activity.markRead,

  "expenses.list": expenses.list,
  "expenses.duplicates": expenses.duplicates,
  "expenses.create": expenses.create,
  "expenses.get": expenses.get,
  "expenses.update": expenses.update,
  "expenses.delete": expenses.remove,
  "expenses.drafts.list": expenseDrafts.list,
  "expenses.drafts.save": expenseDrafts.save,
  "expenses.drafts.discard": expenseDrafts.discard,
  "expenses.scanReceiptStatus": receipts.scanStatus,
  "expenses.scanReceipt": receipts.scan,
  "expenses.bulkUpdate": expenses.bulkUpdate,
  "expenses.mileage.list": mileage.list,
  "expenses.mileage.get": mileage.get,
  "expenses.mileage.create": mileage.create,
  "expenses.mileage.update": mileage.update,
  "expenses.mileage.delete": mileage.remove,
  "expenses.mileage.preview": mileage.preview,
  "expenses.mileage.rates": mileage.rates,
  "expenses.mileage.updateRates": mileage.updateRates,
  "bills.scan": receipts.scanBillOp,
  "expenses.recurring.list": recurringExpenses.list,
  "expenses.recurring.get": recurringExpenses.get,
  "expenses.recurring.create": recurringExpenses.create,
  "expenses.recurring.update": recurringExpenses.update,
  "expenses.recurring.delete": recurringExpenses.remove,

  "files.list": files.list,
  "files.upload": files.upload,
  "files.get": files.get,
  "files.content": files.content,
  "files.link": files.link,
  "files.delete": files.remove,

  "attachments.list": attachments.list,
  "attachments.upload": attachments.upload,
  "attachments.content": attachments.content,
  "attachments.delete": attachments.remove,
  "bills.uploadDocument": attachments.uploadBillDocument,
  "bills.attachDocument": attachments.attachBillDocument,

  "banking.sync": banking.sync,
  "banking.parsePreview": banking.parsePreview,
  "banking.importStatement": banking.importStatement,
  "banking.simplefinConnect": banking.simplefinConnect,
  "banking.plaidLinkToken": banking.plaidLinkToken,
  "banking.plaidExchange": banking.plaidExchange,
  "banking.plaidSandboxConnect": banking.plaidSandboxConnect,

  "banking.reconciliations.list": reconciliation.list,
  "banking.reconciliations.get": reconciliation.get,
  "banking.reconciliations.start": reconciliation.start,
  "banking.reconciliations.update": reconciliation.update,
  "banking.reconciliations.clear": reconciliation.clear,
  "banking.reconciliations.finish": reconciliation.finish,
  "banking.reconciliations.undo": reconciliation.undo,
  "banking.reconciliations.delete": reconciliation.remove,
  "banking.transactions.matchCandidates": reconciliation.matchCandidates,
  "banking.transactions.match": reconciliation.match,
  "banking.transactions.unmatch": reconciliation.unmatch,

  "taxPayments.list": taxPayments.list,
  "taxPayments.get": taxPayments.get,
  "taxPayments.history": taxPayments.history,
  "taxPayments.create": taxPayments.create,
  "taxPayments.update": taxPayments.update,
  "taxPayments.delete": taxPayments.remove,

  "apps.expenseCategorizer.stats": banking.categorizerStats,
  "apps.expenseCategorizer.run": banking.categorizerRun,
  "apps.expenseCategorizer.test": banking.categorizerTest,

  "expenses.ai.status": ai.status,
  "expenses.ai.run": ai.run,
  "expenses.ai.test": ai.test,
  "expenses.ai.suggestions": ai.suggestions,
  "expenses.ai.decide": ai.decideSuggestion,
} as const;
