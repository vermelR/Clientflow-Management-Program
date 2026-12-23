/* The records as they are stored today, plus this pass's additive
   fields. Nothing here renames or removes an existing field: an older
   build of the web app reads these documents unchanged and simply
   ignores what it does not know about. */

import type { Instant, LocalDate } from "./time";

export type Actor = "rohan" | "muse" | "system";
export type Scope = "read" | "write" | "send" | "admin";

export type GigStatus = "inquiry" | "hold" | "booked" | "completed" | "cancelled";
export type StoredInvoiceStatus = "draft" | "sent" | "paid";
export type DerivedInvoiceStatus = StoredInvoiceStatus | "partial" | "overdue";
export type LeadSource = "referral" | "text" | "instagram" | "email" | "website" | "other";
export type PreferredContact = "email" | "phone" | "instagram" | "text";
export type PricingStatus = "set" | "tbd" | "included";
export type CommunicationChannel = "instagram" | "text" | "email" | "call" | "in_person" | "other";

export interface Client {
  id: string;
  createdAt?: LocalDate;
  name: string;
  email?: string;
  phone?: string;
  company?: string;
  source?: string;
  notes?: string;
  plannerName?: string;
  plannerEmail?: string;
  // --- added this pass ---
  leadSource?: LeadSource;
  referrerName?: string;
  channelHandle?: string;
  preferredContact?: PreferredContact;
  lastContactAt?: Instant;
  nextFollowUpAt?: Instant;
  deletedAt?: Instant;
  updatedAt?: Instant;
}

export interface ScheduleRow {
  id: string;
  date: LocalDate;
  name: string;
  startTime?: string;
  endTime?: string;
  venue?: string;
}

export interface Expense {
  id: string;
  category: string;
  name: string;
  amount: number;        // dollars
}

export interface Gig {
  id: string;
  clientId: string;
  title: string;
  type?: string;
  status: GigStatus;
  date: LocalDate;
  endDate?: LocalDate;
  startTime?: string;
  endTime?: string;
  venue?: string;
  address?: string;
  guestCount?: string;
  fee?: number | "";     // dollars; the quoted figure until invoiced
  needs?: string;
  notes?: string;
  schedule?: ScheduleRow[];
  expenses?: Expense[];
  // --- added this pass ---
  inquiryReceivedAt?: Instant;
  leadSource?: LeadSource;
  referrerName?: string;
  channelHandle?: string;
  quoteAmount?: number;          // dollars, mirrors `fee` semantics
  quoteSentAt?: Instant;
  quoteStatus?: "none" | "draft" | "sent" | "accepted" | "declined";
  quoteLines?: QuoteLine[];
  holdExpiresAt?: Instant;
  decisionDeadline?: Instant;
  lastContactAt?: Instant;
  nextFollowUpAt?: Instant;
  travelMiles?: number;
  travelFee?: number;
  loadInAt?: Instant;
  loadInContact?: string;
  setupAt?: Instant;
  balanceDueAt?: Instant;
  depositAmount?: number;
  depositPaidAt?: Instant;
  balancePaidAt?: Instant;
  needsApproval?: boolean;
  needsApprovalReasons?: string[];
  approvedBy?: Actor;
  approvedAt?: Instant;
  deletedAt?: Instant;
  updatedAt?: Instant;
}

export interface InvoiceItem {
  name: string;
  qty: number;
  price: number;         // dollars
  comp: boolean;         // the stored flag; exposed as is_included
  details?: { name: string; qty: number }[];
  includedInPackageId?: string;
}

export interface InvoiceGroup { name: string; items: InvoiceItem[] }

export interface Payment {
  id: string;
  date: LocalDate;
  amount: number;        // dollars
  method?: string;
  note?: string;
  recordedAt?: Instant;
}

export interface Invoice {
  id: string;
  number: string;
  clientId: string;
  eventId?: string;
  status: StoredInvoiceStatus;
  issueDate: LocalDate;
  dueDate: LocalDate;
  taxRate?: number;
  groups?: InvoiceGroup[];
  discounts?: { name: string; amount: number }[];
  payments?: Payment[];
  notes?: string;
  hotelEnabled?: boolean;
  hotelText?: string;
  paidDate?: LocalDate;
  kind?: "uploaded";
  manualTotal?: number;
  share?: { id: string; createdAt: Instant; revokedAt?: Instant };
  // --- added this pass ---
  sendRequestedAt?: Instant;
  sendRequestedBy?: Actor;
  needsApproval?: boolean;
  needsApprovalReasons?: string[];
  approvedBy?: Actor;
  deletedAt?: Instant;
  updatedAt?: Instant;
}

export interface ContractTerms {
  fee?: number;
  depositPercent?: number;
  depositType?: "percent" | "flat";
  depositValue?: number;
  overtimeRate?: number;
  cancelDays?: number;
  cancelPercent?: number;
  hotelRequired?: boolean;
}

export interface Contract {
  id: string;
  number: string;
  title: string;
  clientId: string;
  eventId?: string;
  invoiceId?: string;
  date: LocalDate;
  sections?: { heading: string; body: string }[];
  terms?: ContractTerms;
  status?: "draft" | "void";
  sentAt?: Instant;
  dj?: { kind: string; name: string; dataUrl?: string; signedAt: Instant };
  client?: { kind: string; name: string; email?: string; dataUrl?: string; signedAt: Instant };
  share?: { id: string; createdAt: Instant; revokedAt?: Instant };
  voidedAt?: Instant;
  // --- added this pass ---
  sendRequestedAt?: Instant;
  sendRequestedBy?: Actor;
  needsApproval?: boolean;
  needsApprovalReasons?: string[];
  deletedAt?: Instant;
  updatedAt?: Instant;
}

export interface Package {
  id: string;
  name: string;
  qty?: number;
  price?: number | "" | null;   // dollars; null/"" means not priced
  details?: { name: string; qty: number }[];
  createdAt?: LocalDate;
  // --- added this pass ---
  description?: string;
  isIncluded?: boolean;
  includedInPackageId?: string;
  standalonePrice?: number | null;
  pricingStatus?: PricingStatus;
  eventTypes?: string[];
  active?: boolean;
  sortOrder?: number;
  deletedAt?: Instant;
  updatedAt?: Instant;
}

export interface QuoteLine {
  packageId?: string;
  name: string;
  qty: number;
  unitPrice: number | null;     // dollars; null when TBD
  isIncluded: boolean;
  includedInPackageId?: string;
  amount: number;               // dollars
  pricingStatus: PricingStatus;
}

export interface DepositRule { type: "percent" | "flat"; value: number }

export interface FollowUpCadence { inquiryDays: number[] }

export interface Settings {
  businessName?: string;
  ownerName?: string;
  email?: string;
  phone?: string;
  address?: string;
  currency?: string;
  taxRate?: number;
  invoicePrefix?: string;
  nextInvoiceNumber?: number;
  contractPrefix?: string;
  nextContractNumber?: number;
  paymentInstructions?: string;
  defaultDueDays?: number;
  hotelText?: string;
  calendlyUrl?: string;
  apiBaseUrl?: string;
  // --- added this pass ---
  deposit?: DepositRule;
  overtimeRate?: number;
  cancelDays?: number;
  cancelPercent?: number;
  paymentMethods?: string[];
  followUpCadence?: FollowUpCadence;
  staleInquiryDays?: number;
  holdDurationDays?: number;
  requireApprovalToSend?: boolean;
  publicInquiriesEnabled?: boolean;
  [key: string]: unknown;       // the app owns other keys; never drop them
}

/** The one document that is a DJ's whole database. */
export interface Account {
  settings: Settings;
  clients: Client[];
  events: Gig[];
  invoices: Invoice[];
  contracts: Contract[];
  packages: Package[];
  deviceId?: string;
  schema?: number;
  [key: string]: unknown;
}

export interface Communication {
  id: string;
  clientId: string;
  gigId?: string;
  channel: CommunicationChannel;
  direction: "inbound" | "outbound";
  summary: string;
  body?: string;
  occurredAt: Instant;
  actor: Actor;
  externalRef?: string;
  createdAt: Instant;
}

export interface AuditEntry {
  id: string;
  at: Instant;
  actor: Actor;
  keyName?: string;
  resource: string;
  resourceId: string;
  action: string;
  fields?: string[];
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  requestId?: string;
}

export interface ApiKeyRecord {
  hash: string;
  uid: string;
  name: string;
  scopes: Scope[];
  actor: Actor;
  createdAt: Instant;
  lastUsedAt?: Instant | null;
  revokedAt?: Instant | null;
  rotatedFrom?: string;
}

export interface IdempotencyRecord {
  key: string;
  uid: string;
  route: string;
  bodyHash: string;
  status: number;
  response: unknown;
  createdAt: Instant;
  expiresAt: Instant;
}

export interface WebhookSubscription {
  id: string;
  url: string;
  events: string[];
  secret: string;
  active: boolean;
  createdAt: Instant;
  failureCount?: number;
  disabledAt?: Instant;
}

export interface WebhookDelivery {
  id: string;
  subscriptionId: string;
  event: string;
  eventId: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  lastAttemptAt?: Instant;
  responseStatus?: number;
  error?: string;
  createdAt: Instant;
}
