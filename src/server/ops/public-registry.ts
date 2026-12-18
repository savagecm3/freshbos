/**
 * Ops for the public portal, checkout links, share links and the Stripe webhook, registered in
 * src/server/ops/index.ts with one spread.
 */
import * as pub from "./public";
import * as paypal from "./paypal";
import * as stripe from "./stripe";

export const publicOps = {
  "public.shareLink": pub.shareLink,
  "public.logo": pub.logo,
  "public.invoice": pub.getInvoice,
  "public.invoicePdf": pub.invoicePdf,
  "public.invoiceViewed": pub.invoiceViewed,
  "public.invoiceAttachment": pub.invoiceAttachment,
  "public.invoiceCheckout": pub.invoiceCheckout,
  "public.estimate": pub.getEstimate,
  "public.estimatePdf": pub.estimatePdf,
  "public.estimateViewed": pub.estimateViewed,
  "public.estimateAttachment": pub.estimateAttachment,
  "public.estimateImage": pub.estimateImage,
  "public.estimateAccept": pub.estimateAccept,
  "public.estimateCheckout": pub.estimateCheckout,
  "public.checkoutLink": pub.getCheckoutLink,
  "public.checkoutLinkCheckout": pub.checkoutLinkCheckout,
  "stripe.webhook": stripe.webhook,
  "public.invoicePayPal": paypal.invoicePayPal,
  "public.invoicePayPalCapture": paypal.invoicePayPalCapture,
  "paypal.webhook": paypal.webhook,
} as const;
