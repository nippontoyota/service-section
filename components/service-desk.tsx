"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import Image from "next/image";
import { ArrowUpRight, Banknote, ChevronRight, Eye, EyeOff, FileText, LayoutDashboard, LogOut, Search, ShieldCheck, Trash2, Upload, Users, X } from "lucide-react";
import { accountType, accountTypeLabels, balance, canApprove, cashierDailyReport, compareCashierTokens, paymentReferenceLabel, billAmount, billType, isCancelled, isSupportingNote, isUploaderRole, customerKey, groupCustomers, isPaid, indiaDate, jobTitle, money, report, reviewsRequests, submissionProblem, teamLeaderBranchBills, tokenNumber, type DeskBill, type Metric, type Snapshot, type Staff } from "@/lib/desk";
import { DEMO_KEY, demoAccounts, demoAction, demoDeleteStaff, demoPdf, freshDemo, upgradeDemo } from "@/lib/desk-demo";
import type { ExtractedBill } from "@/lib/pdf/extract";
import { importReferenceBills, isBuiltInSample } from "@/lib/import-reference-bills";
import { DeskShell } from "./desk-shell";
import { DeskSidebar } from "./desk-sidebar";
import { demoSetMakesBills, hasTwoSides, isBillSide, leaderWork, mayMakeBills } from "@/lib/bill-side";
import { Brand } from "./desk-brand";
import { fileIdentity, selectFiles, restoreDrafts, withWorkers, type UploadFile } from "@/lib/upload-queue";
import { customerPhone } from "@/lib/whatsapp";
import { readApiResponse } from "@/lib/api-response";
import { OperationDialog, OperationStatus, useOperation } from "./operation-feedback";
import { boundedRequest, requestJson, RequestTimeoutError, type OperationFile } from "@/lib/operation";
import { cashierRows, demoSettlement, normalizeSettlementRequest, receivableGroups, releaseCleared, submittedDay, sameVehicleBills, payerBalance, recordablePayers } from "@/lib/settlement";
import { ApprovalPanel, PaymentRoutePicker, TeamLeaderWorkspace } from "./approval-panel";
import { approvalActions, arrangementApproved, demoApproval, normalizeApprovalRequest, validateApproval, cashierAccessible } from "@/lib/approval";
import { SettlementPanel } from "./settlement-panel";
import { handoverNote, Handovers, PaymentsTaken } from "./handovers";
import { demoConfirmHandover, handovers } from "@/lib/handover";
import { AllBills, CashierReceipts, DailyCollections, longDate, UnpaidCredit } from "./accounts-pages";
import { AccountsBill } from "./accounts-bill";
import { unpaidCredit } from "@/lib/accounts";
import { billGroupDepartments, demoDeclareBillGroups, demoReleaseBillGroup, demoRemindGroup, isBillGroupWaiting, validateDeclaration, type BillGroupDeclaration } from "@/lib/bill-group";
import { cancelOwner, cancelsDepartment, demoCancelBill, demoKeepBill, demoReplaceBills, demoSetCanceller, pdfAlreadySubmitted, validateReplacement, type ReplacementChoice } from "@/lib/cancellation";
import { CancelBillButton, CancellationRequests, ReplacementNotice, ReplacementQuestion } from "./cancellation";
import { NotificationMenuButton, NotificationPanel, usePhoneNotifications } from "./phone-notifications";
import { disablePhone } from "@/lib/phone-notifications";
import { allBillsViewLabels, billSectionLabels, dashboardViews, sectionBills, type AllBillsView, type BillSection } from "@/lib/bill-sections";
import { accountsStateIn, billStateIn, BillTimeline, dateTime, DeskDialog, settlementAudit, statusClass } from "./desk-parts";
import { HeadOffice } from "./head-office";
import { ActivityLog, BillHistory } from "./bill-history";
import { AdvisorHome } from "./advisor-home";
import { waitingGroupFor } from "@/lib/cars";
import { olderNeeded, withOlder, type OlderBills, type OlderPage } from "@/lib/desk-older";
import { isHeadOffice } from "@/lib/head-office";
import "./service-desk.css";

const labels = { cashier: "Cashier", service_advisor: "Service advisor", super_admin: "Super admin", security: "Security", team_leader: "Team Leader", accessories: "Accessories", counter_sale: "Counter sale", accounts_head: "Accounts head", service_advisor_bp: "Service advisor BP", bp_team_leader: "BP Team Leader" };
const accountTypeOptions = Object.entries(accountTypeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>);
const homeTab = (staff: Staff | null | undefined, demo: boolean) => staff && (staff.role === "cashier" || reviewsRequests(staff)) ? "overview" : staff?.role === "bp_team_leader" ? "all_bills" : staff?.role === "accounts_head" ? "collections" : demo ? "bills" : "overview";
const noSubscription = () => () => {};
const metricNames = { paid: "Total paid bills", unpaid: "Total unpaid bills", pending: "Awaiting approval" };
const billSections: BillSection[] = ["today", "pastPending", "pastCompleted"];
const empty: Snapshot = { bills: [], payments: [], staff: [], audit: [], as_of: "" };
type ActionBody = { action: string; target?: string; reason?: string; [key: string]: unknown };

function WhatsAppIcon() {
  return <svg className="sd-whatsapp-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2Z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/>
    <path d="M8.3 6.7c-.3-.7-.6-.7-.9-.7h-.7c-.3 0-.6.1-.9.4s-1.2 1.2-1.2 2.8 1.2 3.2 1.4 3.4 2.4 3.7 5.9 5.1c2.9 1.1 3.5.9 4.2.8s2.1-.9 2.4-1.7.3-1.5.2-1.7-.3-.3-.7-.5l-2.4-1.1c-.3-.1-.6-.2-.8.2l-1.1 1.3c-.2.2-.4.3-.8.1s-1.5-.5-2.9-1.8c-1.1-1-1.8-2.1-2-2.5s0-.5.2-.7l.5-.6.3-.5c.1-.2 0-.4 0-.6Z" fill="currentColor" transform="translate(3 2.5) scale(.75)"/>
  </svg>;
}

const readDemo = (): Snapshot => {
  const stored = JSON.parse(localStorage.getItem(DEMO_KEY) || "null") ?? freshDemo();
  const upgraded = upgradeDemo(stored);
  if (upgraded !== stored) localStorage.setItem(DEMO_KEY,JSON.stringify(upgraded));
  return upgraded;
};

export function ServiceDesk({ demo, ready, initial, initialError = "", openBill }: { demo: boolean; ready: boolean; initial?: { profile: Staff; snapshot?: Snapshot }; initialError?: string; openBill?: string }) {
  const [profile, setProfile] = useState<Staff | null>(initial?.profile ?? null);
  // What the last refresh sent, joined with the older finished bills fetched once after signing in.
  const [current, setData] = useState<Snapshot>(initial?.snapshot ?? empty), [older, setOlder] = useState<OlderBills | null>(null), [olderTry, setOlderTry] = useState(0);
  const ownerId = profile && !profile.must_change_password ? profile.id : undefined;
  const data = useMemo(() => withOlder(current, older, ownerId), [current, older, ownerId]), needsOlder = !demo && olderNeeded(current, older, ownerId);
  useEffect(() => {
    if (!needsOlder || !ownerId) return;
    let left = false, retry: ReturnType<typeof setTimeout> | undefined;
    (async () => {
      const bills: OlderPage["bills"] = [], payments: OlderPage["payments"] = [];
      for (let next: OlderPage["next"] = null; ;) {
        const page: OlderPage = await requestJson("/api/desk?older=1" + (next ? `&at=${encodeURIComponent(next.at)}&id=${next.id}` : ""));
        if (left) return;
        bills.push(...page.bills); payments.push(...page.payments); next = page.next;
        setOlder({ owner: ownerId, cutoff: page.cutoff, bills: [...bills], payments: [...payments], done: !next });
        if (!next) return;
      }
    })().catch(() => { if (!left) retry = setTimeout(() => setOlderTry(n => n + 1), 30000); });
    return () => { left = true; clearTimeout(retry); };
  }, [needsOlder, ownerId, current.cutoff, olderTry]);
  const [busy, setBusy] = useState(false);
  const feedback = useOperation();
  const uncertain = useRef(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [authTransition, setAuthTransition] = useState<"in" | "out" | null>(null);
  const authLock = useRef(false);
  const [notice, setNotice] = useState(initialError);
  // False until this page's code is running. A browser too old for it never gets there.
  const started = useSyncExternalStore(noSubscription, () => true, () => false);
  const [restoring, setRestoring] = useState(demo || Boolean(initialError));
  const [refreshError, setRefreshError] = useState(initialError);
  const [tab, setTab] = useState(homeTab(initial?.profile, demo));
  const [allBillsView, setAllBillsView] = useState<AllBillsView>("today_pending");
  const [metric, setMetric] = useState<Metric>("paid");
  const [query, setQuery] = useState("");
  const [customerFilter, setCustomerFilter] = useState<string | null>(null);
  const [advisor, setAdvisor] = useState("");
  const [analyticsDay, setAnalyticsDay] = useState(() => indiaDate());
  const previousToday = useRef(indiaDate());
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [billGroupChoice, setBillGroupChoice] = useState<Record<string, BillGroupDeclaration>>({});
  const [replacementChoice, setReplacementChoice] = useState<Record<string, ReplacementChoice>>({});
  const [phones, setPhones] = useState<Record<string, string>>({});
  const [gateDocuments, setGateDocuments] = useState<Record<string, { jobNumber: string; jobDate: string }>>({});
  const [gatePages, setGatePages] = useState<Record<string, string>>({});
  const [gateLinks, setGateLinks] = useState<Record<string, string>>({});
  const [gateQr, setGateQr] = useState<Record<string, string>>({});
  const [paymentForm, setPaymentForm] = useState<{ billId: string; kind: "insurance" | "credit" } | null>(null);
  // A bill a phone notification asked for. It waits here through sign-in until the bill has arrived.
  const opened = initial?.snapshot?.bills.some(b => b.id === openBill) ? openBill! : null;
  const wanted = useRef<string | null>(opened ? null : openBill ?? null);
  const [selectedId, setSelectedId] = useState<string | null>(opened), [payNow, setPayNow] = useState(false);
  const [pdfUrl, setPdfUrl] = useState("");
  const [files, setFiles] = useState<UploadFile[]>(() => isUploaderRole(initial?.profile.role) && initial?.snapshot ? restoreDrafts(initial.snapshot) : []);
  const preview = files.flatMap(f => f.bills);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const batchLock = useRef(false);
  const refreshVersion = useRef(0);
  const lastRefresh = useRef(0);
  const localUrls = useRef(new Map<string, string>());
  const pdfRequest = useRef(0);
  const pdfDisplayStart = useRef("");
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState("");
  const profileId = useRef(initial?.profile.id);
  const initialFetch = useRef(demo || Boolean(initialError));
  const clearPreviews = useCallback(() => {
    pdfRequest.current++;
    for (const url of localUrls.current.values()) URL.revokeObjectURL(url);
    localUrls.current.clear();
    setPdfUrl(""); setPdfError(""); setPdfLoading(false); setPaymentForm(null);
  }, []);
  const acceptSnapshot = useCallback((snapshot: Snapshot, user: Staff | null) => {
    lastRefresh.current = Date.now();
    setData(snapshot); setProfile(user); setRestoring(false); setRefreshError("");
    if (user?.id !== profileId.current) {
      clearPreviews(); setFiles([]); setSelectedId(null); setUploadOpen(false);
      setPhones({}); setGateLinks({}); setGatePages({}); setGateDocuments({}); setTokens({}); setBillGroupChoice({}); setReplacementChoice({}); setAdvisor("");
      setTab(homeTab(user, demo));
      profileId.current = user?.id;
    }
    if (wanted.current && user && !user.must_change_password) {
      if (snapshot.bills.some(b => b.id === wanted.current)) { pdfRequest.current++; setSelectedId(wanted.current); setPdfUrl(""); setPdfLoading(false); setPdfError(""); }
      else setNotice(isBillSide(user) ? "That notification is for your other workspace. Switch to it in the menu to see it." : "That request is no longer waiting, or this account cannot open it.");
      wanted.current = null;
    }
    const recoveringUncertain = uncertain.current;
    if (isUploaderRole(user?.role) && !batchLock.current) setFiles(current => {
      const recovered = restoreDrafts({ ...snapshot, bills: snapshot.bills.filter(b => b.uploaded_by === user!.id) });
      const confirmed = new Set(snapshot.bills.filter(b => b.uploads?.confirmed_at).map(b => b.upload_id));
      const retained = current.filter(f => !f.uploadId || (!confirmed.has(f.uploadId) && (!recoveringUncertain || !snapshot.drafts || recovered.some(d => d.uploadId === f.uploadId)))).map(f => {
        const restored = recovered.find(d => d.uploadId === f.uploadId);
        return restored ? { ...f, ...restored, id: f.id, file: f.file, localUrl: f.localUrl } : f;
      });
      return [...retained, ...recovered.filter(d => !retained.some(f => f.uploadId === d.uploadId))];
    });
  }, [clearPreviews, demo]);
  useEffect(() => {
    if (!profile) return;
    // Retired customer-sharing queues must not reappear from an older browser session.
    try {
      sessionStorage.removeItem("desk-sharing-batch:" + profile.id);
      sessionStorage.removeItem("desk-shared-batches:" + profile.id);
    } catch { /* Storage cleanup is optional. */ }
  }, [profile]);
  const [showPassword, setShowPassword] = useState(false);
  const [showNewStaffPassword, setShowNewStaffPassword] = useState(false);
  const [staffPassword, setStaffPassword] = useState("");
  const staffForm = useRef<HTMLFormElement>(null);

  const api = useCallback(async (url: string, body?: unknown) => {
    const write = Boolean(body);
    if (write && uncertain.current) throw new Error("Refresh status before retrying the uncertain request.");
    try {
      return await requestJson(url, { method: body ? "POST" : "GET", credentials: "same-origin", headers: {
        "Content-Type": "application/json",
      }, body: body ? JSON.stringify(body) : undefined }, write);
    } catch (error) {
      if (error instanceof RequestTimeoutError && error.write) { uncertain.current = true; setNeedsRefresh(true); }
      throw error;
    }
  }, []);
  const refresh = useCallback(async () => {
    const version = refreshVersion.current;
    if (demo) {
      const result = await requestJson("/api/demo/reference-bills");
      if (version !== refreshVersion.current) return;
      const current = readDemo();
      if (current.bills.some(isBuiltInSample) && !localStorage.getItem("service-desk-before-reference-import")) {
        localStorage.setItem("service-desk-before-reference-import",JSON.stringify(current));
      }
      const snapshot = importReferenceBills(current,result.bills);
      localStorage.setItem(DEMO_KEY,JSON.stringify(snapshot));
      const id = sessionStorage.getItem("desk-demo-user");
      const user = snapshot.staff.find(p => p.id === id && p.active) ?? null;
      acceptSnapshot(snapshot, user);
    } else if (ready) {
      const response = await boundedRequest(async signal => {
        const response = await fetch("/api/desk", { credentials: "same-origin", cache: "no-store", signal });
        return { status: response.status, result: response.status === 401 ? null : await readApiResponse(response) };
      });
      if (version !== refreshVersion.current) return;
      if (response.status === 401) { acceptSnapshot(empty, null); clearPreviews(); setFiles([]); return; }
      const result = response.result;
      if (version === refreshVersion.current) acceptSnapshot(result.snapshot ?? empty, result.profile);
    }
  }, [demo, ready, acceptSnapshot, clearPreviews]);
  useEffect(() => {
    let refreshing = false;
    const listener = (initial = false) => {
      const today = indiaDate();
      if (today !== previousToday.current) { const yesterday = previousToday.current; setAnalyticsDay(current => current === yesterday ? today : current); previousToday.current = today; }
      if (refreshing || authLock.current || batchLock.current || feedback.lock.current || uncertain.current) return;
      if (!initial && (!profile || profile.must_change_password || document.hidden || document.querySelector('dialog[open]') || Date.now() - lastRefresh.current < 60000)) return;
      refreshing = true;
      void refresh().catch(e => { setNotice(e.message); setRefreshError(e.message); }).finally(() => { refreshing = false; });
    };
    // Demo tabs share local data; storage notifications do not need an API call.
    const storage = (event: StorageEvent) => {
      if (!demo || event.key !== DEMO_KEY || authLock.current || batchLock.current || feedback.lock.current) return;
      const snapshot = readDemo(), id = sessionStorage.getItem("desk-demo-user");
      acceptSnapshot(snapshot, snapshot.staff.find(p => p.id === id && p.active) ?? null);
    };
    const timer = window.setInterval(() => listener(), 60000);
    window.addEventListener("storage", storage);
    if (initialFetch.current) { initialFetch.current = false; listener(true); }
    return () => { window.removeEventListener("storage", storage); window.clearInterval(timer); };
  }, [refresh, feedback.lock, profile, demo, acceptSnapshot]);
  const phone = usePhoneNotifications(profile, Boolean(profile && isBillSide(profile)), demo);
  useEffect(() => { if (openBill) window.history.replaceState(null, "", "/"); }, [openBill]);
  // A notification tapped while BillDesk is already open.
  useEffect(() => {
    const worker = navigator.serviceWorker;
    if (!worker || demo) return;
    const tapped = (event: MessageEvent) => {
      if (event.data?.type !== "billdesk-open" || typeof event.data.bill !== "string") return;
      wanted.current = event.data.bill;
      // Mid-save, the refresh that follows the save opens it instead.
      if (!profile || authLock.current || batchLock.current || feedback.lock.current || uncertain.current) return;
      void refresh().catch(e => { setNotice(e.message); setRefreshError(e.message); });
    };
    worker.addEventListener("message", tapped);
    return () => worker.removeEventListener("message", tapped);
  }, [demo, profile, refresh, feedback.lock]);
  useEffect(() => { if (!demo && profile?.role === "security" && !profile.must_change_password) window.location.replace("/security"); }, [profile, demo]);
  useEffect(() => () => clearPreviews(), [clearPreviews]);
  useEffect(() => {
    if (!files.length) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [files.length]);


  function save(snapshot: Snapshot) { localStorage.setItem(DEMO_KEY, JSON.stringify(snapshot)); acceptSnapshot(snapshot, profile); }
  async function refreshStatus() {
    await refresh();
    uncertain.current = false; setNeedsRefresh(false);
  }
  async function refreshAfterWrite() {
    await refresh().catch(e => { uncertain.current = true; setNeedsRefresh(true); setRefreshError("Action succeeded, but the workspace could not refresh. " + e.message); });
  }
  async function perform(task: () => Promise<void>, text = "Refreshing workspace…", success = "Workspace refreshed", display: "fullscreen" | "inline" = "inline") {
    const refreshing = task === refreshStatus;
    if (uncertain.current && !refreshing) { setNotice("Refresh status before retrying the uncertain request."); return; }
    if (batchLock.current || !feedback.begin(text, undefined, display)) return;
    refreshVersion.current++;
    setBusy(true); setNotice("");
    try { await task(); await feedback.finish("success", success); return true; }
    catch (e) {
      const message = e instanceof Error ? e.message : "Something went wrong";
      setNotice(message);
      if (refreshing) setRefreshError(message);
      if (e instanceof RequestTimeoutError && e.write) { uncertain.current = true; setNeedsRefresh(true); }
      await feedback.finish("failure", e instanceof RequestTimeoutError && e.write ? "Result uncertain" : "Action could not be completed", message);
      return false;
    } finally { refreshVersion.current++; setBusy(false); }
  }
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (feedback.lock.current || authLock.current) return;
    const form = new FormData(event.currentTarget);
    authLock.current = true; setAuthTransition("in");
    let navigating = false;
    try { await perform(async () => {
      const staffId = String(form.get("staffId")).trim().toLowerCase();
      const password = String(form.get("password"));
      if (demo) {
        const snapshot = readDemo();
        const overrides = JSON.parse(localStorage.getItem("desk-demo-passwords") || "{}");
        const account = snapshot.staff.find(p => p.staff_id === staffId && p.active);
        const expected = overrides[staffId] ?? demoAccounts.find(p => p.staff_id === staffId)?.password;
        if (!account || expected !== password) throw new Error("Invalid user ID or password");
        sessionStorage.setItem("desk-demo-user", account.id);
        acceptSnapshot(snapshot, account);
      } else {
        const result = await api("/api/auth/login", { staffId, password });
        if (result.profile?.role === "security" && !result.profile.must_change_password) {
          window.location.replace("/security"); navigating = true; return;
        }
        // Keep recovery IDs until the first real snapshot arrives.
        setProfile(result.profile);
        await refreshAfterWrite();
      }
      setMetric("paid"); setCustomerFilter(null);
    }, "Signing in…", "Signed in", "fullscreen"); } finally {
      if (!navigating) { authLock.current = false; setAuthTransition(null); }
    }
  }
  async function logout() {
    if (feedback.lock.current || authLock.current) return;
    if (batchLock.current) { setNotice("Wait for the current batch to finish before signing out."); return; }
    if (files.length && !window.confirm("Leave unfinished work? Uploaded drafts can be recovered; local files must be selected again.")) return;
    authLock.current = true; setAuthTransition("out");
    if (!feedback.begin("Signing out…")) { authLock.current = false; setAuthTransition(null); return; }
    refreshVersion.current++;
    try {
      if (!demo) { await api("/api/auth/logout", {}); await disablePhone(false).catch(() => {}); }
      refreshVersion.current++;
      sessionStorage.removeItem("desk-demo-user"); setProfile(null); setData(empty); setOlder(null); setSelectedId(null); clearPreviews(); profileId.current = undefined; setFiles([]); setTokens({}); setBillGroupChoice({}); setReplacementChoice({}); setUploadOpen(false); setShowPassword(false); setNotice(""); setStaffPassword("");
      setPhones({}); setGateLinks({}); setGatePages({}); setGateDocuments({});
      await feedback.finish("success", "Signed out");
    } catch (e) { const message = e instanceof Error ? e.message : "Could not sign out. Please retry."; setNotice(message); await feedback.finish("failure", "Sign-out could not be confirmed", message); }
    finally { refreshVersion.current++; authLock.current = false; setAuthTransition(null); }
  }
  async function action(body: ActionBody) {
    if (!profile) return;
    return await perform(async () => {
      if (demo) {
        const snapshot = readDemo();
        const current = snapshot.staff.find(p => p.id === profile.id);
        if (!current?.active) throw new Error("Account disabled");
        if (approvalActions.includes(body.action as typeof approvalActions[number])) save(demoApproval(snapshot, current, normalizeApprovalRequest(body)));
        else if (body.action === "confirm_handover") save(demoConfirmHandover(snapshot, current, body.targets as string[]));
        else if (["collect_batch","arrange","update_settlement","revoke_settlement"].includes(body.action)) save(demoSettlement(snapshot, current, normalizeSettlementRequest(body)));
        else if (["approve","collect","reverse"].includes(body.action)) save(demoAction(snapshot, current, body.action, body.target!, body.reason, body.method as string | undefined, body.otherMethod as string | undefined, body.transactionId));
        else if (body.action === "release_bill_group") save(demoReleaseBillGroup(snapshot, current, body.target!, body.reason));
        else if (body.action === "remind_bill_group") save(demoRemindGroup(snapshot, current, body.target!));
        else if (body.action === "cancel_bill") save(demoCancelBill(snapshot, current, body.target!, body.reason || ""));
        else if (body.action === "keep_bill") save(demoKeepBill(snapshot, current, body.target!));
        else if (body.action === "accessories_canceller") save(demoSetCanceller(snapshot, current, body.target!, Boolean(body.enabled), "accessories"));
        else if (body.action === "counter_sale_canceller") save(demoSetCanceller(snapshot, current, body.target!, Boolean(body.enabled), "counter_sale"));
        else if (body.action === "makes_bills") save(demoSetMakesBills(snapshot, current, body.target!, Boolean(body.enabled)));
        else if (body.action === "switch_side") {
          const side = snapshot.staff.find(p => p.active && (body.bills ? p.bills_for === current.id : p.id === current.bills_for));
          if (!side) throw new Error("This account has only one workspace");
          sessionStorage.setItem("desk-demo-user", side.id); acceptSnapshot(snapshot, side);
        } else if (body.action === "delete_staff") {
          const next = demoDeleteStaff(snapshot, current, body.target!);
          const target = snapshot.staff.find(p => p.id === body.target)!;
          const passwords = JSON.parse(localStorage.getItem("desk-demo-passwords") || "{}");
          delete passwords[target.staff_id];
          localStorage.setItem("desk-demo-passwords", JSON.stringify(passwords));
          setStaffPassword(""); save(next);
        } else if (body.action === "password") {
          if (String(body.password).length < 12) throw new Error("Use at least 12 characters");
          const passwords = JSON.parse(localStorage.getItem("desk-demo-passwords") || "{}");
          passwords[profile.staff_id] = body.password;
          localStorage.setItem("desk-demo-passwords", JSON.stringify(passwords));
          current.must_change_password = false; save(snapshot); setProfile({ ...current });
        } else {
          if (current.role !== "super_admin") throw new Error("Super admin required");
          const passwords = JSON.parse(localStorage.getItem("desk-demo-passwords") || "{}");
          let target = snapshot.staff.find(p => p.id === body.target);
          if (body.action === "create_staff") {
            if (typeof body.password !== "string" || body.password.length < 6 || body.password.length > 8) throw new Error("Use a password between 6 and 8 characters");
            if (body.role === "general_manager" && snapshot.staff.some(p => p.general_manager && p.active)) throw new Error("This branch already has an active General Manager. Disable that one first.");
            if (body.role === "team_leader" && snapshot.staff.some(p => p.role === "team_leader" && !p.manager && !p.general_manager && p.active)) throw new Error("This branch already has an active Team Leader");
            if (snapshot.staff.some(p => p.staff_id === body.staffId)) throw new Error("User ID already exists");
            target = { id: crypto.randomUUID(), staff_id: String(body.staffId), full_name: String(body.fullName), role: ["general_manager", "service_manager"].includes(String(body.role)) ? "team_leader" : body.role === "bp_manager" ? "bp_team_leader" : body.role as Staff["role"], manager: ["service_manager", "bp_manager"].includes(String(body.role)), general_manager: body.role === "general_manager", active: true, must_change_password: false, branch_id: null };
            snapshot.staff.push(target);
          }
          if (!target || target.id === current.id) throw new Error("Select another staff account");
          if (body.action === "toggle_staff") { if (body.active && target.role === "team_leader" && !target.manager && !target.general_manager && snapshot.staff.some(p => p.id !== target!.id && p.active && !p.manager && !p.general_manager && p.role === "team_leader")) throw new Error("This branch already has an active Team Leader"); target.active = Boolean(body.active); }
          else {
            const password = body.action === "create_staff" ? body.password : "Demo!" + crypto.randomUUID().slice(0,16);
            passwords[target.staff_id] = password; target.must_change_password = body.action === "reset_staff";
            localStorage.setItem("desk-demo-passwords", JSON.stringify(passwords));
            if (body.action === "reset_staff") setStaffPassword(target.staff_id + " · " + password);
          }
          snapshot.audit.unshift({ id: crypto.randomUUID(), bill_id: null, actor_id: current.id, action: body.action, created_at: new Date().toISOString(), detail: { target: target.id } });
          save(snapshot);
        }
      } else {
        const result = await api("/api/desk", body);
        if (result.temporaryPassword) setStaffPassword("Temporary password: " + result.temporaryPassword);
        await refreshAfterWrite();
      }
      if (body.action === "create_staff") { staffForm.current?.reset(); setStaffPassword(""); setShowNewStaffPassword(false); }
      if (body.action === "delete_staff") setStaffPassword("");
      setNotice(body.action === "remind_bill_group" ? "Reminder sent. It shows on that department's BillDesk and on phones with notifications on." : body.action === "confirm_handover" ? "Money received. It is now in today's receipts." : body.action === "collect_batch" ? reviewsRequests(profile!) ? "Payment recorded. Cash and cheques stay under To hand over until the cashier confirms having them." : "Collection recorded for the selected bills." : body.action === "arrange" ? "Arrangement and any initial payment saved." : body.action === "collect" ? "Bill marked as paid and moved to Archive." : body.action === "delete_staff" ? "Account permanently deleted." : body.action === "release_bill_group" ? "Bills released to the cashier without waiting for the rest." : body.action === "cancel_bill" ? "Bill cancelled. Its invoice number is free to resubmit." : body.action === "keep_bill" ? "Both bills kept. The cancellation request is closed." : body.action === "switch_side" ? "" : "Saved successfully.");
    }, ({ remind_bill_group: "Sending reminder…", collect_batch: "Recording payment…", confirm_handover: "Confirming money received…", arrange: "Saving arrangement…", update_settlement: "Saving follow-ups…", revoke_settlement: "Revoking approval…", reextract: "Reading original PDF…", collect: "Recording payment…", approve: "Approving bill…", reverse: "Reversing payment…", password: "Changing password…", create_staff: "Creating staff account…", delete_staff: "Deleting staff account…", toggle_staff: "Changing staff access…", reset_staff: "Resetting staff password…", release_bill_group: "Releasing to cashier…", cancel_bill: "Cancelling bill…", keep_bill: "Keeping both bills…", switch_side: "Switching…" } as Record<string, string>)[body.action] || "Saving changes…", ["collect", "collect_batch"].includes(body.action) ? "Payment recorded" : body.action === "switch_side" ? (body.bills ? "Now in My bills" : "Now in Manager work") : "Changes saved", body.action === "reextract" ? "fullscreen" : "inline");
  }
  function updateFile(id: string, patch: Partial<UploadFile>) {
    setFiles(current => current.map(f => f.id === id ? { ...f, ...patch } : f));
  }
  function addFiles(incoming: File[]) {
    const { added, errors } = selectFiles(files, incoming);
    const entries = added.map(file => {
      const id = crypto.randomUUID(), localUrl = URL.createObjectURL(file);
      localUrls.current.set(id, localUrl);
      return { id, identity: fileIdentity(file), name: file.name, file, localUrl, progress: 0, bills: [], state: "selected" as const };
    });
    setFiles(current => [...current, ...entries]);
    setNotice(errors.join(" "));
  }
  async function upload(item: UploadFile, report: (patch: Partial<UploadFile>) => void): Promise<DeskBill[]> {
    if (!profile) throw new Error("Staff login required");
    const file = item.file;
    report({ state: "uploading", progress: 0, error: undefined });
    if (demo) {
      if (!file) throw new Error("Reselect the original PDF.");
      const form = new FormData(); form.set("file", file);
      report({ state: "reading", progress: 0 });
      const result = await requestJson("/api/demo/extract", { method: "POST", body: form }, false);
      const snapshot = readDemo();
      if (pdfAlreadySubmitted(snapshot.bills, result.hash)) throw new Error("This PDF has already been submitted");
      const uploadId = item.uploadId || crypto.randomUUID();
      await demoPdf(uploadId, file);
      report({ uploadId, stored: true });
      if (item.localUrl) localUrls.current.set(uploadId, item.localUrl);
      const bills: DeskBill[] = result.bills.map((b: ExtractedBill) => ({
        id: crypto.randomUUID(), upload_id: uploadId, customer_name: b.customerName, vehicle_no_display: b.vehicleNo, vin: b.vin,
        customer_reference: b.customerReference || null, job_card_reference: b.jobCardReference || null,
        field_confidence: { ...b.confidence, document: b.document },
        invoice_reference: b.invoiceReference || null, invoice_date: b.invoiceDate, amount_paise: b.amountPaise,
        amount_evidence: b.amountEvidence, payment_evidence: b.paymentEvidence, extraction_issues: b.extractionIssues,
        page_from: b.pageFrom, page_to: b.pageTo, uploaded_by: profile.id, created_at: new Date().toISOString(),
        approved_at: null, approved_by: null, approval_status: "pending", status: "needs_review",
        uploads: { original_filename: file.name, confirmed_at: null, file_hash: result.hash },
      }));
      snapshot.bills.push(...bills); save(snapshot);
      return bills;
    }
    let uploadId = item.uploadId;
    if (!item.stored) {
      if (!file) throw new Error("Reselect the original PDF to finish uploading.");
      const init = await api("/api/uploads/init", { uploadId, filename: file.name, size: file.size, type: "application/pdf" });
      uploadId = init.uploadId;
      report({ uploadId, signedUrl: init.signedUrl });
      try { await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("PUT", init.signedUrl); xhr.setRequestHeader("Content-Type", "application/pdf");
        xhr.upload.onprogress = event => { if (event.lengthComputable) report({ progress: Math.round(event.loaded / event.total * 100) }); };
        xhr.onload = () => xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error("PDF upload failed. Retry this file."));
        xhr.onerror = () => reject(new Error("PDF upload failed. Check your connection and retry."));
        xhr.timeout = 120_000; xhr.ontimeout = () => reject(new Error("PDF upload timed out. Retry this file."));
        xhr.send(file);
      }); } catch (transferError) {
        // Check storage through processing before asking the user to transfer again.
        try {
          report({ state: "reading" });
          const result = await api("/api/uploads/" + uploadId + "/process", {});
          report({ stored: true });
          if (item.localUrl && uploadId) localUrls.current.set(uploadId, item.localUrl);
          return result.bills;
        } catch { throw transferError; }
      }
      report({ stored: true });
    }
    if (item.localUrl && uploadId) localUrls.current.set(uploadId, item.localUrl);
    report({ state: "reading", progress: 100 });
    const result = await api("/api/uploads/" + uploadId + "/process", {});
    return result.bills;
  }
  async function uploadFiles(only?: UploadFile) {
    if (batchLock.current || uncertain.current) return;
    const pending = only ? [only] : files.filter(f => !f.bills.length && (f.state === "selected" || f.state === "failed"));
    if (!pending.length || !feedback.begin("Uploading and reading PDFs…", pending.length)) return;
    batchLock.current = true; refreshVersion.current++; setBatchBusy(true); setNotice("");
    let failed = 0;
    // Each PDF has one progress entry; concurrent workers never overwrite one another.
    const statuses: OperationFile[] = pending.map(item => ({ id: item.id, name: item.name, state: "selected", progress: 0 }));
    const reportBatch = () => feedback.progress("Uploading and reading PDFs…", statuses.filter(item => item.state === "ready").length, pending.length, [...statuses]);
    reportBatch();
    try {
      await withWorkers(pending, async item => {
        const report = (patch: Partial<UploadFile>) => {
          updateFile(item.id, patch);
          const index = statuses.findIndex(entry => entry.id === item.id);
          const before = statuses[index], state = patch.state ?? before.state;
          statuses[index] = { ...before, state, progress: patch.progress ?? before.progress, since: state === before.state ? before.since : Date.now() };
          reportBatch();
        };
        try { report({ bills: await upload(item, report), state: "ready", progress: 100, error: undefined }); }
        catch (e) { failed++; report({ state: "failed", error: e instanceof Error ? e.message : "Upload failed. Retry this file." }); }
      }, demo ? 2 : 4);
      // Reading a PDF can reveal colleagues' bills for the same customer, which the review questions depend on.
      // Best effort: submitting checks again on the server and reloads.
      if (!demo && failed < pending.length) await refresh().catch(() => {});
      setNotice(`${pending.length - failed} PDF(s) ready for review. ${failed} failed.`);
      await feedback.finish(failed ? "failure" : "success", failed ? "Some PDFs could not be read" : "PDFs ready for review", failed ? "Review the failed PDFs and retry processing." : undefined);
    } finally { refreshVersion.current++; batchLock.current = false; setBatchBusy(false); }
  }
  const phoneFor = (bill: DeskBill) => phones[bill.id] ?? "";
  function reserveWhatsAppTab() {
    try {
      const popup = window.open("about:blank", "_blank");
      if (popup) { popup.opener = null; popup.document.title = "Preparing WhatsApp"; popup.document.body.textContent = "Preparing your message…"; }
      // Opening a new tab hands it focus; reclaim it immediately so the async Clipboard
      // API (used later, after the server round trip) still finds this document focused --
      // without this, navigator.clipboard.write() silently rejects with "Document is not focused."
      window.focus();
      return popup;
    } catch { return null; }
  }
  function dataUrlToFile(dataUrl: string, filename: string) {
    const [header, b64] = dataUrl.split(",");
    const mime = /data:(.*?);base64/.exec(header)?.[1] || "image/png";
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], filename, { type: mime });
  }
  function issueGatePass(bill: DeskBill) {
    if (demo || feedback.lock.current || uncertain.current || batchLock.current) return;
    let phone: string;
    try { phone = customerPhone(phoneFor(bill)); } catch (e) { setNotice((e as Error).message); return; }
    const popup = reserveWhatsAppTab();
    setGateLinks(current => ({ ...current, [bill.id]: "" }));
    setGatePages(current => ({ ...current, [bill.id]: "" }));
    setGateQr(current => ({ ...current, [bill.id]: "" }));
    void perform(async () => {
      try {
        const result = await boundedRequest(async signal => {
          const response = await fetch("/api/gate-passes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ billId: bill.id, phone, jobs: sameVehicleBills(bill, data.bills).filter(b => !b.gate_completed).map(b => ({ billId: b.id, jobNumber: gateDocuments[b.id]?.jobNumber ?? b.job_card_reference ?? "", jobDate: gateDocuments[b.id]?.jobDate || indiaDate() })) }), signal });
          const result = await response.json();
          if (!response.ok) throw new Error((result.error || "Gate pass could not be prepared.") + (result.blockers?.length ? " Bills: " + result.blockers.map((b: { reference: string }) => b.reference).join(", ") : ""));
          return result;
        }, true);
        setGateLinks(current => ({ ...current, [bill.id]: result.whatsappUrl }));
        setGatePages(current => ({ ...current, [bill.id]: result.link }));
        setGateQr(current => ({ ...current, [bill.id]: result.qr }));
        setGateDocuments({});
        // Sending the QR as a web link puts it through whatever rendering quirks the
        // customer's browser/in-app-viewer has (dark-mode inversion and the like); sharing
        // the PNG directly as an image sidesteps that entirely, so it's tried first, alongside
        // the pass message (customer name, vehicle, expiry) but with no link in it. The Web
        // Share file target is mobile-only in practice (desktop browsers essentially never
        // have WhatsApp registered as a share target). The Clipboard API only allows writing
        // non-text data within a short window of a real user click (transient activation) --
        // doing that write automatically here, after the fetch above and this share attempt,
        // routinely missed that window and silently failed, leaving whatever was previously on
        // the clipboard (another bill's QR, or anything else the cashier had copied) to be
        // pasted instead. copyGateQr below is a separate action tied to its own button click so
        // it always has a fresh window.
        let shared = false;
        try {
          const file = dataUrlToFile(result.qr, `gate-pass-${result.pass.number || "pass"}.png`);
          if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], text: result.message });
            shared = true;
            popup?.close();
          }
        } catch { /* unsupported, blocked, or cancelled -- fall through */ }
        if (!shared) {
          try { if (popup && !popup.closed) popup.location.replace(result.whatsappUrl); } catch { popup?.close(); }
        }
        setNotice(shared ? "Gate pass image shared."
          : "Gate pass ready. Press \"Copy QR image\" below, then switch to the WhatsApp chat that just opened (with the pass message already filled in), paste the image (Ctrl+V or Cmd+V), and press Send.");
      } catch (e) { popup?.close(); throw e; }
    }, "Issuing gate pass…", "Gate pass ready", "fullscreen");
  }
  async function copyGateQr(bill: DeskBill) {
    const dataUrl = gateQr[bill.id];
    if (!dataUrl) return;
    try {
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) throw new Error("Clipboard image copy is not supported in this browser");
      const file = dataUrlToFile(dataUrl, `gate-pass-${bill.id}.png`);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": file })]);
      setNotice("QR image copied. Switch to the WhatsApp chat and press Ctrl+V (or Cmd+V), then press Send.");
    } catch {
      // Never leave a different bill's QR silently sitting in the clipboard to be pasted by mistake.
      try { await navigator.clipboard.writeText(""); } catch { /* ignore */ }
      setNotice('Could not copy the QR image in this browser. Use "Download QR image" below and attach it manually instead.');
    }
  }
  // A car that already has bills waiting takes this one in by itself, so there is nothing to ask.
  const joins = (b: DeskBill) => waitingGroupFor(data.bills.find(x => x.id === b.id) ?? b, data.bills);
  const declarationOf = (b: DeskBill): BillGroupDeclaration | undefined => joins(b) ? { hasOtherBills: false } : billGroupChoice[b.id];
  async function submit(only?: UploadFile) {
    if (batchLock.current || feedback.lock.current || uncertain.current || !profile) return;
    setNotice("");
    if (files.some(f => !f.bills.length || f.state === "uploading" || f.state === "reading")) {
      setNotice("Finish reading or remove the remaining PDFs before submitting this batch."); return;
    }
    const candidates = (only ? [only] : files).filter(submittable);
    if (!candidates.length) return;
    // Validate each PDF independently -- one incomplete bill (e.g. a mixed-customer
    // batch where only some bills have answered the bill-group question) must not
    // block every other, already-ready PDF in the same batch from submitting.
    const billTokens: Record<string, string | null> = Object.fromEntries(preview.map(b => [b.id, tokenNumber(tokens[b.id] ?? b.token_number)]));
    const bills = [...new Map([...preview, ...data.bills].map(b => [b.id, b])).values()];
    const pending: UploadFile[] = [];
    for (const item of candidates) {
      try {
        for (const draft of item.bills) {
          const b = bills.find(b => b.id === draft.id)!;
          try {
            if (!b.payment_route && !isSupportingNote(b)) throw new Error("Choose a payment route first");
            if (!isSupportingNote(b)) validateDeclaration(declarationOf(b));
            validateReplacement(b, data, replacementChoice[b.id]);
            if (b.settlement && !b.settlement.revoked && ['draft', 'returned'].includes(b.settlement.state || '')) validateApproval(b.settlement, bills.filter(x => x.settlement?.id === b.settlement!.id), data.payments);
          } catch (e) { throw new Error(`${b.invoice_reference || item.name}: ${(e as Error).message}`); }
        }
        pending.push(item);
      } catch (e) { updateFile(item.id, { error: (e as Error).message }); }
    }
    if (!pending.length) { setNotice("Nothing ready to submit -- answer the question(s) shown on the remaining PDF(s)."); return; }
    if (!feedback.begin("Submitting bills…", pending.reduce((n, f) => n + f.bills.length, 0), "inline")) return;
    batchLock.current = true; refreshVersion.current++; setBatchBusy(true);
    const submittedBills: DeskBill[] = [];
    let failed = 0;
    const totalBills = pending.reduce((n, f) => n + f.bills.length, 0);
    try {
      await withWorkers(pending, async item => {
        updateFile(item.id, { state: "submitting", error: undefined });
        try {
          const itemTokens = Object.fromEntries(item.bills.map(b => [b.id, billTokens[b.id]]));
          const itemDeclarations = Object.fromEntries(item.bills.map(b => [b.id, declarationOf(b)!]));
          const itemReplacements = Object.fromEntries(item.bills.filter(b => replacementChoice[b.id] !== undefined).map(b => [b.id, replacementChoice[b.id]]));
          const now = new Date().toISOString();
          const submitted = item.bills.map(b => ({ ...b, token_number: billTokens[b.id], customer_phone: b.customer_phone || null, uploads: { ...b.uploads!, confirmed_at: now } }));
          if (demo) {
            let snapshot = readDemo();
            if (pdfAlreadySubmitted(snapshot.bills, item.bills[0].uploads?.file_hash, item.uploadId)) throw new Error("This PDF has already been submitted");
            submitted.forEach(b => {
              const index = snapshot.bills.findIndex(existing => existing.id === b.id);
              snapshot.bills[index] = { ...b, customer_id: "demo-customer:" + customerKey(b) };
              snapshot.audit.unshift({ id: crypto.randomUUID(), bill_id: b.id, actor_id: profile.id, action: "submitted", created_at: now, detail: { token_number: billTokens[b.id] } });
            });
            demoReplaceBills(snapshot, profile, submitted, itemReplacements);
            demoDeclareBillGroups(snapshot, profile, submitted, itemDeclarations);
            for (const settlement of new Map(snapshot.bills.filter(b => b.upload_id === item.uploadId && b.settlement?.state === "draft").map(b => [b.settlement!.id, b.settlement!])).values()) {
              if (snapshot.bills.filter(b => b.settlement?.id === settlement.id).every(b => b.uploads?.confirmed_at)) snapshot = demoApproval(snapshot, profile, normalizeApprovalRequest({ action: "submit_request", requestId: crypto.randomUUID(), settlementId: settlement.id, revision: settlement.revision }));
            }
            save(snapshot);
          } else await api("/api/uploads/" + item.uploadId + "/confirm", { tokens: itemTokens, declarations: itemDeclarations, replacements: itemReplacements });
          submittedBills.push(...submitted);
          feedback.progress("Submitting bills…", submittedBills.length, totalBills);
          setFiles(current => current.filter(f => f.id !== item.id));
          setSelectedId(current => item.bills.some(b => b.id === current) ? null : current);
        } catch (e) { failed++; updateFile(item.id, { state: "ready", error: e instanceof Error ? e.message : "Submission failed. Retry this PDF." }); }
      });
      const submittedIds = new Set(submittedBills.map(b => b.id));
      const remaining = preview.filter(b => !submittedIds.has(b.id));
      // A refresh failure must not turn a confirmed submission into a failed write.
      if (!demo) await refreshAfterWrite();
      if (!remaining.length) { setUploadOpen(false); setSelectedId(null); }
      const skipped = candidates.length - pending.length;
      setNotice(`${pending.length - failed} PDF(s) submitted to the selected workflow. ${failed ? `${failed} failed; retry the remaining PDFs. ` : ""}${skipped ? `${skipped} skipped; answer the question(s) shown on them, then submit again.` : ""}`);
      await feedback.finish(failed ? "failure" : "success", failed ? "Some bills were not submitted" : "Bills submitted", failed ? "Successful submissions are saved. Review the failed PDFs before retrying." : undefined);
    } finally { refreshVersion.current++; batchLock.current = false; setBatchBusy(false); }
  }
  function forgetPreview(uploadId: string) {
    const url = localUrls.current.get(uploadId);
    if (url) {
      URL.revokeObjectURL(url);
      for (const [key, value] of localUrls.current) if (value === url) localUrls.current.delete(key);
    }
    pdfRequest.current++; setPdfUrl(""); setPdfLoading(false); setPdfError("");
  }
  async function removeFile(item: UploadFile) {
    if (batchLock.current || busy) return;
    if (item.uploadId && !window.confirm("Delete this uploaded draft PDF and its draft bills?")) return;
    await perform(async () => {
      if (item.uploadId) {
        if (demo) { const snapshot = readDemo(); snapshot.bills = snapshot.bills.filter(b => b.upload_id !== item.uploadId); save(snapshot); }
        else { const result = await api("/api/uploads/" + item.uploadId + "/delete", {}); if (result.warning) setNotice(result.warning); }
      }
      forgetPreview(item.uploadId || item.id);
      setFiles(current => current.filter(f => f.id !== item.id));
      if (!demo && item.uploadId) await refreshAfterWrite();
    }, "Deleting draft…", "Draft removed");
  }
  async function deleteBill(bill: DeskBill) {
    if (!window.confirm(`Delete draft ${bill.invoice_reference || bill.uploads?.original_filename || "bill"}? This cannot be undone. Other bills in the PDF will remain.`)) return;
    await perform(async () => {
      let warning: string | undefined;
      if (demo) {
        if (!isUploaderRole(profile?.role) || bill.uploaded_by !== profile!.id || bill.uploads?.confirmed_at || bill.approval_status !== "pending") throw new Error("Only your own draft bills can be deleted");
        const snapshot = readDemo();
        if (bill.settlement && snapshot.bills.some(b => b.id !== bill.id && b.settlement?.id === bill.settlement!.id)) throw new Error("This bill is part of a multi-bill credit/insurance request. Update the request to remove it, or delete the other bills first.");
        snapshot.bills = snapshot.bills.filter(b => b.id !== bill.id); save(snapshot);
      } else { const result = await api("/api/bills/" + bill.id + "/delete", {}); warning = result.warning; }
      forgetPreview(bill.upload_id);
      setFiles(current => current.map(f => f.uploadId === bill.upload_id ? { ...f, localUrl: undefined, bills: f.bills.filter(b => b.id !== bill.id) } : f).filter(f => f.uploadId !== bill.upload_id || f.bills.length));
      setSelectedId(null); setPdfUrl("");
      if (!demo) await refreshAfterWrite();
      setNotice(warning || "Draft bill deleted.");
    }, "Deleting draft…", "Draft deleted");
  }
  function choosePaymentRoute(bill: DeskBill, route: "ordinary" | "insurance" | "credit") {
    if (busy || batchBusy || needsRefresh) return;
    if (route === "ordinary") {
      // Reflect the choice immediately; the write below still goes through the
      // normal save-and-refresh flow, which corrects this if it fails.
      const previousRoute = bill.payment_route;
      setData(current => ({ ...current, bills: current.bills.map(b => b.id === bill.id ? { ...b, payment_route: "ordinary" } : b) }));
      void action({ action: "set_bill_route", target: bill.id, requestId: crypto.randomUUID() }).then(ok => {
        if (!ok) setData(current => ({ ...current, bills: current.bills.map(b => b.id === bill.id ? { ...b, payment_route: previousRoute } : b) }));
      });
    }
    else setPaymentForm({ billId: bill.id, kind: route });
  }
  function releaseGroup(group: string) {
    const reason = window.prompt("Release this customer's bills to the cashier now, before all declared bills are in? Say why.");
    if (reason) void action({ action: "release_bill_group", target: group, reason });
  }
  function selectBill(id: string | null, pay = false) {
    pdfRequest.current++; setSelectedId(id); setPayNow(pay); setPdfUrl(""); setPdfLoading(false); setPdfError("");
  }
  async function openPdf(bill: DeskBill) {
    const request = ++pdfRequest.current;
    setPdfLoading(true); setPdfError(""); setPdfUrl("");
    try {
      const cacheKey = demo || isUploaderRole(profile?.role) && !bill.uploads?.confirmed_at ? bill.upload_id : bill.id;
      let url = localUrls.current.get(cacheKey);
      if (!url) {
        let blob: Blob;
        if (demo && !bill.reference_file) {
          const stored = await demoPdf(bill.upload_id);
          if (!stored) throw new Error("This PDF is not stored in this browser. Please upload the original again.");
          blob = stored;
        } else {
          const address = demo ? "/api/demo/reference-bills?file=" + encodeURIComponent(bill.reference_file || "") : `/api/bills/${bill.id}/pdf`;
          const started = "pdf-download-start:" + request;
          performance.mark(started);
          blob = await boundedRequest(async signal => {
            const response = await fetch(address, { signal });
            if (!response.ok) throw new Error("PDF could not be downloaded. Please retry.");
            return response.blob();
          });
          performance.measure("pdf-download", started); performance.clearMarks(started);
        }
        if (request !== pdfRequest.current) return;
        url = URL.createObjectURL(blob); localUrls.current.set(cacheKey, url);
      }
      if (request !== pdfRequest.current) return;
      pdfDisplayStart.current = "pdf-display-start:" + request;
      performance.mark(pdfDisplayStart.current);
      setPdfUrl(url);
    } catch (e) { if (request === pdfRequest.current) { setPdfError(e instanceof Error ? e.message : "PDF could not be loaded"); setPdfLoading(false); } }
  }

  const blocked = (item: UploadFile) => item.bills.some(b => submissionProblem(b));
  function submittable(item: UploadFile) { return item.bills.length > 0 && item.state === "ready" && !blocked(item); }
  function submitLabel(items: UploadFile[]) {
    return items.length > 1 ? "Submit all reviewed bills" : "Submit reviewed bills";
  }

  if (restoring && !profile) return <DeskShell><OperationDialog operation={feedback.operation} onDismiss={feedback.dismiss}/><OperationStatus operation={feedback.operation}/>{refreshError ? <div role="alert"><p>{refreshError}</p><button onClick={() => void perform(refreshStatus)}>Retry workspace</button></div> : undefined}</DeskShell>;

  if (!profile) return <div className="sd-login"><OperationDialog operation={feedback.operation} onDismiss={feedback.dismiss}/><OperationStatus operation={feedback.operation}/>
    <section className="sd-login-story" aria-labelledby="sd-login-title">
      <header className="sd-login-brand"><Brand/><span className="sd-portal-label">SERVICE PORTAL</span></header>
      <div className="sd-login-intro"><span className="sd-eyebrow">CARE THAT GOES THE EXTRA MILE</span><h1 id="sd-login-title">Great service.<br /><span>Starts here.</span></h1><p>From the service bay to the counter.<br />Every bill. Every detail. In one place.</p></div>
      <div className="sd-fortuner-stage">
        <div className="sd-fortuner-backdrop" aria-hidden="true" />
        <Image className="sd-fortuner-image" src="/images/toyota-fortuner.png" alt="Pearl white Toyota Fortuner in a front three-quarter view" width={1536} height={1024} sizes="(max-width: 760px) 100vw, 60vw" priority />
        <div className="sd-fortuner-caption"><span>TOYOTA</span><strong>Fortuner.</strong></div>
        <span className="sd-fortuner-detail">Built for the journey.<br />Cared for by Nippon.</span>
      </div>
    </section>
    <section className="sd-login-panel"><div className="sd-login-card"><div className="sd-login-product"><Brand /><span>THE SERVICE WORKSPACE</span></div><span className="sd-eyebrow">{demo ? "LOCAL PDF TESTING · DEMO ACCOUNTS" : "NIPPON TOYOTA · STAFF ACCESS"}</span><h2>Welcome to your desk.</h2><p>Sign in with your individual staff account.</p>
      {!demo && !ready ? <p className="sd-alert">Staff login needs Supabase configuration. Follow the setup instructions in README.md.</p> : <form method="post" onSubmit={login}>
        {/* Without method="post", submitting before this page's code runs would put the password in the web address. */}
        {!started && <p className="sd-alert sd-not-started">Still loading. If this message stays, this browser is too old for BillDesk. Update it, or sign in on another device.</p>}
        <label>User ID<input disabled={busy || Boolean(authTransition)} name="staffId" placeholder="e.g. cashier01" autoComplete="username" required /></label>
        <label>Password<span className="sd-password-field"><input disabled={busy || Boolean(authTransition)} name="password" type={showPassword ? "text" : "password"} autoComplete="current-password" required /><button className="sd-password-toggle" type="button" aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword(value => !value)}>{showPassword ? <EyeOff size={19}/> : <Eye size={19}/>}</button></span></label>
        <button className="sd-primary" disabled={!started || busy || Boolean(authTransition)}>{busy ? "Signing in…" : "Sign in"}<ArrowUpRight size={18}/></button>
      </form>}
      {notice && <p role="alert" className="sd-alert">{notice}</p>}
      {needsRefresh && <button onClick={() => void perform(refreshStatus)}>Refresh status</button>}
      {demo && <div className="sd-demo-accounts"><strong>Try a workspace</strong>{demoAccounts.map(p => <div key={p.id}><span>{labels[p.role]}<b>{p.staff_id}</b></span><code>{p.password}</code></div>)}<small>Local test accounts. The three supplied PDFs load automatically; workflow changes stay in this browser.</small></div>}
      <small className="sd-muted">Need access? Contact your centre administrator.</small>
    </div></section>
  </div>;

  if (profile.must_change_password) return <div className="sd-loading"><OperationDialog operation={feedback.operation} onDismiss={feedback.dismiss}/><div className="sd-password"><OperationStatus operation={feedback.operation}/><Brand/><h1>Set your own password.</h1><p>Your temporary password must be changed before you can access bills.</p><form method="post" onSubmit={e => { e.preventDefault(); void action({ action: "password", password: new FormData(e.currentTarget).get("password") }); }}><label>New password<input disabled={busy} name="password" type="password" minLength={12} maxLength={128} required autoComplete="new-password"/></label><button className="sd-primary" disabled={busy}>Save password</button></form><p role="status">{notice}</p>{refreshError && <p role="alert">{refreshError}</p>}{(needsRefresh || refreshError) && <button onClick={() => void perform(refreshStatus)}>Refresh status</button>}<button className="sd-plain" disabled={busy || Boolean(authTransition)} onClick={() => void logout()}>Sign out</button></div></div>;

  if (profile.role === "security") return <DeskShell><OperationDialog operation={feedback.operation} onDismiss={feedback.dismiss}/>{demo ? <><p>Gate-pass verification requires a connected staff account.</p><button onClick={() => void logout()}>Sign out</button></> : <a href="/security">Open security workspace</a>}</DeskShell>;
  if (!demo && isHeadOffice(profile)) return <HeadOffice profile={profile} signingOut={Boolean(authTransition)} notice={notice} onExpired={refresh} onSignOut={() => void logout()} feedback={<><OperationDialog operation={feedback.operation} onDismiss={feedback.dismiss}/><OperationStatus operation={feedback.operation}/></>}/>;
  // Everyone with the approvals page: Team Leaders, Service Managers and BP Managers.
  const reviewer = reviewsRequests(profile);
  const visible: Snapshot = demo && profile.role === "bp_team_leader"
    ? { ...data, bills: data.bills.filter(b => data.staff.find(p => p.id === b.uploaded_by)?.role === "service_advisor_bp") }
    : data;
  // Where a branch has a General Manager, nobody else there cancels; theirs is the whole branch's list.
  const generalManager = data.staff.some(p => p.general_manager && p.active && p.branch_id === profile.branch_id);
  const teamLeaderBranchBillsList = profile.role === "team_leader" && !profile.general_manager ? teamLeaderBranchBills(visible.bills, data.staff) : visible.bills;
  // Bills this person can cancel that their main ledger does not list: counter sale and BP for the
  // approving Team Leader, colleagues' bills for the assigned accessories or counter sale person.
  const roleOf = (b: DeskBill) => data.staff.find(p => p.id === b.uploaded_by)?.role;
  const cancelTab = profile.role === "team_leader" && canApprove(profile) && !generalManager ? "other_bills" : cancelsDepartment(profile) ? "branch_department" : null;
  const cancelDepartment = profile.role === "counter_sale" ? "counter sale" : "accessories";
  const cancelTabBills = cancelTab === "other_bills" ? visible.bills.filter(b => b.uploads?.confirmed_at && ["counter_sale", "service_advisor_bp"].includes(roleOf(b) || "") && (cancelOwner(b, data) === "team_leader" || b.cancelled_by === profile.id))
    : cancelTab === "branch_department" ? visible.bills.filter(b => b.uploads?.confirmed_at && roleOf(b) === profile.role) : [];
  const onCancelTab = cancelTab !== null && tab === cancelTab;
  const ownCustomers = new Set(visible.bills.filter(b => b.uploaded_by === profile.id).map(b => b.customer_id || customerKey(b)));
  const ownBills = cancelTab === "branch_department" ? visible.bills.filter(b => b.uploaded_by === profile.id || ownCustomers.has(b.customer_id || customerKey(b))) : teamLeaderBranchBillsList;
  const ledgerBills = onCancelTab ? cancelTabBills : ownBills;
  const dashboardScope: "branch" | "self" | "advisor" | null =
    profile.role === "team_leader" && (tab === "all_bills" || onCancelTab) ? (advisor ? "advisor" : "branch")
    : profile.role === "bp_team_leader" || onCancelTab ? "branch"
    : isUploaderRole(profile.role) ? "self"
    : null;
  const onHome = isUploaderRole(profile.role) && tab === "overview";
  const summary = report(visible, advisor);
  const daily = profile.role === "cashier" ? cashierDailyReport(visible, analyticsDay) : null;
  const paymentBill = paymentForm ? data.bills.find(b => b.id === paymentForm.billId) ?? preview.find(b => b.id === paymentForm.billId) : undefined;
  const selected = data.bills.find(b => b.id === selectedId) ?? preview.find(b => b.id === selectedId);
  const moneyToReceive = profile.role === "cashier" ? handovers(visible).reduce((sum, g) => sum + g.rows.length, 0) : 0;
  const compactCashier = profile.role === "cashier" && selected?.settlement?.state === "approved" && !selected.settlement.revoked;
  // Set only on the advisor's own draft: a submitted bill keeps its normal view.
  const draftProblem = selected && isUploaderRole(profile.role) && selected.uploaded_by === profile.id && !selected.uploads?.confirmed_at ? submissionProblem(selected) : null;
  const compactBill = (reviewer && Boolean(selected?.settlement)) || compactCashier;
  const person = (id: string | null) => data.staff.find(p => p.id === id)?.full_name ?? (id ? "Staff member" : "Deleted staff account");
  const billState = (b: DeskBill) => billStateIn(b, data);
  const accountsState = (b: DeskBill) => accountsStateIn(b, data);
  // The insurer pays the office bank account directly, so the accounts head -- not the
  // cashier -- reconciles and records it; this lists exactly the insurance bills still
  // waiting on that insurer share, regardless of whether the customer's share is settled.
  const insurerCollectionsList = profile.role === "accounts_head" ? visible.bills.filter(b => b.settlement?.kind === "insurance" && arrangementApproved(b.settlement) && !isPaid(b, data.payments) && (payerBalance(b, data.payments, "insurer") || 0) > 0) : [];
  const list = profile.role === "cashier" ? cashierRows(visible, tab, analyticsDay, query) : tab === "insurer_collections" ? insurerCollectionsList : tab === "bills" || tab === "all_bills" || onCancelTab || isUploaderRole(profile.role) ? ledgerBills : summary[metric];
  const matches = (b: DeskBill) => (!customerFilter || (b.customer_id || customerKey(b)) === customerFilter) && [b.token_number,b.customer_name,b.customer_reference,b.vehicle_no_display,b.vin,b.invoice_reference,b.job_card_reference,billType(b),b.field_confidence?.document?.billedTo].some(v => v?.toLowerCase().includes(query.trim().toLowerCase()));
  const rows = [...new Map(list.filter(matches).filter(b => dashboardScope !== "advisor" || b.uploaded_by === advisor).map(b => [b.id,b])).values()];
  if (profile.role === "cashier") rows.sort(compareCashierTokens);
  const showsAllBillsDashboard = dashboardScope !== null;
  const useSections = profile.role !== "cashier" && (tab !== "bills" || showsAllBillsDashboard);
  const customerGroups = useSections ? null : groupCustomers(rows);
  const sections = useSections ? sectionBills(rows, data.payments) : null;
  const tlViews = showsAllBillsDashboard ? dashboardViews(rows, data.payments) : null;
  const selectedGroup = selected ? groupCustomers(visible.bills).find(g => g.id === (selected.customer_id || customerKey(selected))) : undefined;
  const timeline = selected ? demo ? <BillTimeline bill={selected} snapshot={data} person={person}/> : <BillHistory bill={selected} snapshot={data} person={person}/> : null;
  const renderCustomerGroup = (group: ReturnType<typeof groupCustomers>[number]) => <Fragment key={group.id}><tr className="sd-customer-group"><td colSpan={7}><button onClick={() => setCustomerFilter(group.id)}><Users size={16}/><strong>{group.name}</strong><span>{group.reference ? "Customer ID " + group.reference : "Matched by name + vehicle, or kept separate"}</span><b>{group.bills.length} bill{group.bills.length === 1 ? "" : "s"} · {group.bills.some(b => b.amount_paise !== null) ? money(group.total) : "No amount stated"}{group.missingAmounts > 0 ? " + unread totals" : ""}</b></button></td></tr>{group.bills.map(b => <BillRow key={b.id} bill={b} state={billState(b)} outstanding={isCancelled(b) ? null : balance(b, data.payments)} uploader={person(b.uploaded_by)} onSelect={selectBill}/>)}</Fragment>;

  // One bill is a plain row; two or more are one customer's unpaid credit under a shared heading.
  const renderCashierGroup = (group: DeskBill[]) => {
    const grouped = group.length > 1, first = group[0];
    const vehicles = [...new Set(group.map(b => b.vehicle_no_display).filter(Boolean))];
    return <Fragment key={first.id}>{grouped && <tr className="sd-customer-group sd-owed-group"><td colSpan={7}><button onClick={() => setCustomerFilter(first.customer_id || customerKey(first))}><Users size={16}/><strong>{first.customer_name || "Unidentified customer"}</strong><b>{group.length} credit bills · {money(group.reduce((sum, b) => sum + (payerBalance(b, data.payments) || 0), 0))} outstanding</b><span>{vehicles.join(", ")}</span></button></td></tr>}
      {group.map(b => <BillRow key={b.id} bill={b} grouped={grouped} state={billState(b)} outstanding={isCancelled(b) ? null : balance(b, data.payments)} uploader={person(b.uploaded_by)} onSelect={selectBill}/>)}</Fragment>;
  };

  return <div className="sd-app"><OperationDialog operation={feedback.operation} onDismiss={feedback.dismiss}/>
    <DeskSidebar><Brand/><span className="sd-eyebrow">{jobTitle(profile)} WORKSPACE</span>
      {hasTwoSides(profile) && <div className="sd-side-switch" role="group" aria-label="Choose what you are working on">{[false, true].map(bills => <button key={String(bills)} aria-pressed={isBillSide(profile) === bills} disabled={busy || batchBusy || needsRefresh || Boolean(authTransition)} onClick={() => { if (isBillSide(profile) !== bills) void action({ action: "switch_side", bills }); }}>{bills ? "My bills" : leaderWork(profile, data.staff)}</button>)}</div>}
      <nav>
      {profile.role === "accounts_head" && <><button aria-current={tab === "collections" ? "page" : undefined} onClick={() => { setTab("collections"); setQuery(""); setCustomerFilter(null); }}><Banknote size={19}/>Daily collections</button><button aria-current={tab === "unpaid_credit" ? "page" : undefined} onClick={() => { setTab("unpaid_credit"); setQuery(""); setCustomerFilter(null); }}><Users size={19}/>Unpaid credit<span>{unpaidCredit(visible).length}</span></button><button aria-current={tab === "bills" ? "page" : undefined} onClick={() => { setTab("bills"); setQuery(""); setCustomerFilter(null); }}><FileText size={19}/>All bills<span>{ownBills.length}</span></button></>}
      {profile.role !== "accounts_head" && (profile.role !== "bp_team_leader" || reviewer) && <button aria-current={tab === "overview" ? "page" : undefined} onClick={() => { setTab("overview"); setQuery(""); setCustomerFilter(null); }}><LayoutDashboard size={19}/>{reviewer ? "Approvals & follow-up" : isUploaderRole(profile.role) ? "Home" : "Overview"}</button>}
      {reviewer && <button aria-current={tab === "all_bills" ? "page" : undefined} onClick={() => { setTab("all_bills"); setQuery(""); setCustomerFilter(null); setAdvisor(""); }}><FileText size={19}/>All bills<span>{teamLeaderBranchBillsList.length}</span></button>}
      {cancelTab === "other_bills" && <button aria-current={tab === "other_bills" ? "page" : undefined} onClick={() => { setTab("other_bills"); setQuery(""); setCustomerFilter(null); setAdvisor(""); }}><FileText size={19}/>Counter sale &amp; BP<span>{cancelTabBills.length}</span></button>}
      {cancelTab === "branch_department" && <button aria-current={tab === "branch_department" ? "page" : undefined} onClick={() => { setTab("branch_department"); setQuery(""); setCustomerFilter(null); setAdvisor(""); }}><FileText size={19}/>Branch {cancelDepartment}<span>{cancelTabBills.length}</span></button>}
      {!["team_leader", "bp_team_leader", "accounts_head"].includes(profile.role) && <button aria-current={tab === (profile.role === "cashier" ? "archive" : "bills") ? "page" : undefined} onClick={() => { setTab(profile.role === "cashier" ? "archive" : "bills"); setQuery(""); setCustomerFilter(null); }}><FileText size={19}/>{profile.role === "cashier" ? "Archive" : isUploaderRole(profile.role) ? "All bills" : "Bill archive"}<span>{profile.role === "cashier" ? cashierRows(visible, "archive", analyticsDay, "").length : ownBills.length}</span></button>}
      {profile.role === "cashier" && <button aria-current={tab === "receivables" ? "page" : undefined} onClick={() => { setTab("receivables"); setQuery(""); setCustomerFilter(null); }}><FileText size={19}/>Receivables<span>{cashierRows(visible, "receivables", analyticsDay, "").length}</span></button>}
      {profile.role === "cashier" && <button aria-current={tab === "daily" ? "page" : undefined} onClick={() => { setTab("daily"); setQuery(""); setCustomerFilter(null); }}><LayoutDashboard size={19}/>Daily report<span>{cashierRows(visible, "daily", analyticsDay, "").length}</span></button>}
      {profile.role === "cashier" && <button aria-current={tab === "receipts" ? "page" : undefined} onClick={() => { setTab("receipts"); setQuery(""); setCustomerFilter(null); }}><Banknote size={19}/>Receipts{moneyToReceive > 0 && <span aria-label={moneyToReceive + " to receive from leaders"}>{moneyToReceive}</span>}</button>}
      {profile.role === "accounts_head" && <button aria-current={tab === "insurer_collections" ? "page" : undefined} onClick={() => { setTab("insurer_collections"); setQuery(""); setCustomerFilter(null); }}><FileText size={19}/>Insurer collections<span>{insurerCollectionsList.length}</span></button>}
      {profile.role === "super_admin" && <><button aria-current={tab === "staff" ? "page" : undefined} onClick={() => setTab("staff")}><Users size={19}/>Staff accounts</button><button aria-current={tab === "activity" ? "page" : undefined} onClick={() => setTab("activity")}><ShieldCheck size={19}/>Activity log</button></>}
    </nav><div className="sd-sidebar-bottom"><span className="sd-retained"><ShieldCheck size={18}/>Permanent bill history</span><strong>{profile.full_name}</strong><small>{isBillSide(profile) ? "" : profile.staff_id + " · "}{jobTitle(profile)}</small><NotificationMenuButton phone={phone}/><button className="sd-plain" disabled={busy || Boolean(authTransition)} onClick={() => void logout()}><LogOut size={16}/>Sign out</button></div></DeskSidebar>
    <main className="sd-main"><OperationStatus operation={feedback.operation}/>
      {demo && <div className="sd-demo-banner">LOCAL PDF WORKSPACE <span>Supplied PDFs and local uploads · no Supabase connection</span></div>}
      <header className="sd-header"><div><span className="sd-eyebrow">BILLDESK / {jobTitle(profile).toUpperCase()}</span><h1>{onCancelTab ? cancelTab === "other_bills" ? "Counter sale and BP bills." : `Every ${cancelDepartment} bill.` : tab === "all_bills" ? "Every branch bill." : reviewer ? "Review. Approve. Follow up." : tab === "staff" ? "Your people. Their access." : tab === "activity" ? "A record of every action." : tab === "archive" ? "Archive" : tab === "receivables" ? "Receivables" : tab === "daily" ? "Daily report" : tab === "insurer_collections" ? "Insurer collections" : tab === "receipts" ? "Receipts" : tab === "collections" ? "Daily collections" : tab === "unpaid_credit" ? "Unpaid credit" : tab === "bills" ? profile.role === "accounts_head" ? "All bills" : isUploaderRole(profile.role) ? "All your bills." : "The bill archive." : isUploaderRole(profile.role) ? "Prepare bills for payment." : "Overview"}</h1><p>{onCancelTab ? cancelTab === "other_bills" ? "Bills from these departments that you can cancel." : `Submitted ${cancelDepartment} bills for your branch${generalManager ? ". The General Manager cancels them." : ", which you can cancel."}` : tab === "all_bills" ? "All cash, insurance and credit bills for your branch." : isUploaderRole(profile.role) ? "Choose a PDF. Amounts and details are read automatically." : profile.role === "cashier" ? tab === "receipts" ? "Money received each day, to match with Tally." : tab === "archive" ? "Paid bills and supporting documents." : tab === "receivables" ? "Collect outstanding insurance and credit balances, and record follow-ups." : tab === "daily" ? "Everything submitted on this date — pending and paid." : "Today’s submissions. Search to find bills from any date." : reviewer ? "Approve insurance and credit requests, then track payment recovery." : tab === "insurer_collections" ? "Insurance bills with a share still due from the insurer, paid direct to the bank." : tab === "collections" ? "Money recorded in BillDesk each day, to match with the cash box, card machine and bank." : tab === "unpaid_credit" ? "Approved credit that has not been paid yet, and who is responsible for it." : profile.role === "accounts_head" ? "Every submitted bill in your branch, and what is still owed." : "Track paid bills, unpaid bills, and bills awaiting approval."}</p></div><button className="sd-secondary" disabled={busy} onClick={() => void perform(refreshStatus)}>Refresh</button></header>
      {needsOlder && (tab !== "overview" || query.trim()) && !["staff", "activity"].includes(tab) && <p className="sd-older" role="status">Loading older bills…</p>}
      {(refreshError || needsRefresh) && <div className="sd-notice" role="alert">{needsRefresh ? "Result uncertain. Refresh status before retrying." : refreshError}<button disabled={busy} onClick={() => void perform(refreshStatus)}>Retry refresh</button></div>}
      {notice && <div className="sd-notice" role="status">{notice.includes("WhatsApp") && <WhatsAppIcon/>}{notice}<button aria-label="Dismiss message" onClick={() => setNotice("")}><X size={16}/></button></div>}
      <NotificationPanel phone={phone} what={isUploaderRole(profile.role) ? "a request is approved or returned, a bill is paid, a car leaves, or another department needs your bill" : reviewer ? "a request needs your approval or a bill needs cancelling" : "a bill needs cancelling"}/>
      <CancellationRequests snapshot={visible} actor={profile} busy={busy || needsRefresh} onSubmit={action} onSelect={selectBill}/>
      {tab === "staff" && profile.role === "super_admin" ? <section className="sd-panel">
        {!demo && <><h2>Create a branch</h2><form className="sd-staff-form" onSubmit={e => { e.preventDefault(); const f = new FormData(e.currentTarget); void action({ action: "create_branch", code: String(f.get("code")).trim().toUpperCase(), name: f.get("name") }); e.currentTarget.reset(); }}>
          <label>Branch code<input disabled={busy} name="code" autoComplete="off" pattern="[A-Za-z0-9]{3,10}" title="3–10 letters or numbers" required/></label><label>Branch name<input disabled={busy} name="name" maxLength={100} required/></label><button className="sd-primary" disabled={busy}>Create branch</button>
        </form>
        <div className="sd-table-wrap"><table><thead><tr><th>Code</th><th>Name</th></tr></thead><tbody>{(data.branches ?? []).map(b => <tr key={b.id}><td>{b.code}</td><td>{b.name}</td></tr>)}</tbody></table></div></>}
        <h2>Create a staff account</h2><form method="post" ref={staffForm} className="sd-staff-form" onSubmit={e => { e.preventDefault(); const f = new FormData(e.currentTarget); void action({ action: "create_staff", staffId: String(f.get("staffId")).trim().toLowerCase(), fullName: f.get("fullName"), role: f.get("role"), password: f.get("password"), branchId: f.get("branch") || null }); }}>
          <label>Full name<input disabled={busy} name="fullName" maxLength={100} required/></label><label>User ID<input disabled={busy} name="staffId" autoComplete="off" pattern="[A-Za-z0-9_]{3,40}" title="3–40 letters, numbers or underscores" required/></label><label>Password<span className="sd-password-field"><input disabled={busy} name="password" type={showNewStaffPassword ? "text" : "password"} minLength={6} maxLength={8} placeholder="6–8 characters" autoComplete="new-password" required/><button className="sd-password-toggle" type="button" aria-label={showNewStaffPassword ? "Hide password" : "Show password"} aria-pressed={showNewStaffPassword} onClick={() => setShowNewStaffPassword(value => !value)}>{showNewStaffPassword ? <EyeOff size={19}/> : <Eye size={19}/>}</button></span></label><label>Role<select disabled={busy} name="role">{accountTypeOptions}</select></label><label>Branch<select disabled={busy} name="branch"><option value="">No branch (super admin / global accounts head)</option>{(data.branches ?? []).map(b => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}</select></label><button className="sd-primary" disabled={busy}>Create account</button>
        </form>{staffPassword && <div className="sd-alert"><strong>Share privately; shown for this session only.</strong><p><code>{staffPassword}</code></p><button onClick={() => setStaffPassword("")}>Dismiss</button></div>}
        <div className="sd-table-wrap"><table><thead><tr><th>Name / User ID</th><th>Role</th><th>Branch</th><th>Status</th><th>Access</th></tr></thead><tbody>{data.staff.filter(p => !isBillSide(p)).map(p => <tr key={p.id}><td><strong>{p.full_name}</strong><small>{p.staff_id}</small></td><td>{p.id !== profile.id && p.staff_id !== "admin01" ? <select disabled={busy} value={accountType(p)} onChange={e => void action({ action: "change_role", target: p.id, role: e.target.value })}>{accountTypeOptions}</select> : jobTitle(p)}</td><td>{p.branch_id ? (data.branches ?? []).find(b => b.id === p.branch_id)?.code ?? "—" : "—"}</td><td>{p.active ? "Active" : "Disabled"}{p.must_change_password ? " · Temporary password" : ""}</td><td>{["accessories", "counter_sale"].includes(p.role) && p.active && data.staff.some(g => g.general_manager && g.active && g.branch_id === p.branch_id) ? <small>The General Manager cancels bills here</small> : <>{p.role === "accessories" && p.active && <label className="sd-canceller-switch"><input type="checkbox" disabled={busy} checked={p.can_cancel_accessories === true} onChange={e => void action({ action: "accessories_canceller", target: p.id, enabled: e.target.checked })}/>Can cancel accessories bills</label>}{p.role === "counter_sale" && p.active && <label className="sd-canceller-switch"><input type="checkbox" disabled={busy} checked={p.can_cancel_counter_sale === true} onChange={e => void action({ action: "counter_sale_canceller", target: p.id, enabled: e.target.checked })}/>Can cancel counter sale bills</label>}</>}{mayMakeBills(p) && p.active && <label className="sd-canceller-switch"><input type="checkbox" disabled={busy} checked={p.makes_bills === true} onChange={e => void action({ action: "makes_bills", target: p.id, enabled: e.target.checked })}/>Also makes BP bills</label>}{p.id !== profile.id && <div className="sd-actions"><button disabled={busy} onClick={() => void action({ action: "reset_staff", target: p.id })}>Reset password</button><button disabled={busy} onClick={() => void action({ action: "toggle_staff", target: p.id, active: !p.active })}>{p.active ? "Disable" : "Enable"}</button>{p.staff_id !== "admin01" && <button className="sd-danger" disabled={busy} onClick={() => { if (window.confirm(`Permanently delete ${p.full_name} (${p.staff_id})? Their account and access will be removed. Bill and collection history will be retained.`)) void action({ action: "delete_staff", target: p.id }); }}><Trash2 size={16}/>Delete account</button>}</div>}</td></tr>)}</tbody></table></div>
      </section> : tab === "collections" ? <><DailyCollections snapshot={visible} actor={profile} loadingOlder={needsOlder} onSelect={selectBill}/><Handovers snapshot={visible} onSelect={selectBill}/></> : tab === "receipts" && profile.role === "cashier" ? <><Handovers snapshot={visible} busy={busy || needsRefresh} onSelect={selectBill} onConfirm={ids => void action({ action: "confirm_handover", targets: ids })}/><CashierReceipts snapshot={visible} actor={profile} loadingOlder={needsOlder} onSelect={selectBill}/></> : tab === "unpaid_credit" ? <UnpaidCredit snapshot={visible} actor={profile} onSelect={selectBill}/> : profile.role === "accounts_head" && tab === "bills" ? <AllBills snapshot={visible} stateOf={accountsState} onSelect={selectBill}/> : reviewer && tab !== "all_bills" && !onCancelTab ? <><Handovers snapshot={visible} by={profile.id} onSelect={selectBill}/><TeamLeaderWorkspace snapshot={visible} actor={profile} onSelect={selectBill} onPay={id => selectBill(id, true)} onViewBill={bill => { selectBill(bill.id); void openPdf(bill); }}/></> : tab === "activity" && !demo ? <ActivityLog person={person} onOpen={selectBill}/> : tab === "activity" ? <section className="sd-panel"><h2>Staff activity</h2>{data.audit.length ? data.audit.map(a => <div className="sd-audit-row" key={a.id}><ShieldCheck size={17}/><div><strong>{a.action.replaceAll("_"," ")} · {person(a.actor_id)}</strong><small>{dateTime(a.created_at)}{a.detail.reason ? " · " + String(a.detail.reason) : ""}{settlementAudit(a.detail) ? " · " + settlementAudit(a.detail) : ""}</small></div>{a.bill_id && <button onClick={() => { selectBill(a.bill_id); }}>Open bill <ChevronRight size={14}/></button>}</div>) : <p>No activity recorded yet.</p>}</section> : onHome ? <AdvisorHome key={profile.id} onLookup={demo ? undefined : plate => requestJson("/api/desk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "vehicle_history", plate }) }, false)} snapshot={visible} me={profile} busy={busy || batchBusy || needsRefresh} loadingOlder={needsOlder} drafts={files.filter(f => !f.bills.length).length} query={query} setQuery={setQuery}
        onFiles={chosen => { if (chosen.length) { addFiles(chosen); setUploadOpen(true); } }} onUpload={() => setUploadOpen(true)} onOpen={selectBill} onFix={bill => setPaymentForm({ billId: bill.id, kind: bill.settlement!.kind })}
        onRemind={group => void action({ action: "remind_bill_group", target: group })} onRelease={releaseGroup}/> : <>
        {isUploaderRole(profile.role) && <><div className="sd-upload-launch"><button className="sd-primary" onClick={() => setUploadOpen(true)}><Upload size={18}/>Upload bills{files.length ? ` (${files.length})` : ""}</button></div></>}
        {daily && (tab === "overview" || tab === "daily") && <section aria-label="Daily analytics">
          <div className="sd-filters"><label>Submission date<input type="date" value={analyticsDay} onChange={e => setAnalyticsDay(e.target.value || indiaDate())}/></label><button className="sd-plain" onClick={() => setAnalyticsDay(indiaDate())}>Today</button><small>By submission date · current balances · INR</small></div>
          <div className="sd-metrics sd-daily-metrics" aria-live="polite">
            <div className="sd-metric"><span>Total amount billed</span><strong>{money(daily.billedAmount)}</strong><small>{daily.bills} bill{daily.bills === 1 ? "" : "s"}</small></div>
            <div className="sd-metric"><span>Total paid bills</span><strong>{daily.paid}</strong><small>{money(daily.paidAmount)} paid in full</small></div>
            <div className="sd-metric"><span>Collected on these bills</span><strong>{money(daily.collectedAmount)}</strong><small>Actual receipts, including part payments</small></div>
            <div className="sd-metric"><span>Total unpaid bills</span><strong>{daily.unpaid}</strong><small>{money(daily.unpaidAmount)} outstanding</small></div>
          </div>
          {daily.unreadAmounts > 0 && <p className="sd-warning">{daily.unreadAmounts} bill{daily.unreadAmounts === 1 ? " has" : "s have"} unread amounts and {daily.unreadAmounts === 1 ? "is" : "are"} counted above but excluded from monetary totals.</p>}
        </section>}
        {profile.role === "super_admin" && tab === "overview" && <>
          <div className="sd-filters"><label>Uploaded by<select value={advisor} onChange={e => { setAdvisor(e.target.value); setQuery(""); setCustomerFilter(null); }}><option value="">All uploaders</option>{data.staff.filter(p => isUploaderRole(p.role)).map(p => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select></label><small>All dates · current bill status · INR</small></div>
          <div className="sd-metrics" aria-live="polite">{(["paid","unpaid","pending"] as Metric[]).map(m => <button key={m} aria-pressed={metric === m} className={"sd-metric " + (metric === m ? "is-selected" : "")} onClick={() => { setMetric(m); setQuery(""); setCustomerFilter(null); }}><span>{metricNames[m]}<ArrowUpRight size={18}/></span><strong>{summary[m].length}</strong><small>{m === "paid" ? money(summary.paidAmount) + " paid" : m === "unpaid" ? money(summary.unpaidAmount) + " unpaid · includes awaiting approval" : "Waiting for cashier approval"}</small></button>)}</div>
          {summary.unreadAmounts > 0 && <p className="sd-warning">{summary.unreadAmounts} bill{summary.unreadAmounts === 1 ? " has" : "s have"} unread amounts and {summary.unreadAmounts === 1 ? "is" : "are"} counted above but excluded from monetary totals.</p>}
        </>}
        {tlViews && (() => {
          const todayCount = tlViews.today_all.length;
          const pendingCount = tlViews.today_pending.length + tlViews.past_pending.length;
          const completedCount = tlViews.completed.length;
          const totalCount = rows.length;
          const byAdvisor = new Map<string, number>();
          for (const b of rows) { const key = b.uploaded_by || "unassigned"; byAdvisor.set(key, (byAdvisor.get(key) ?? 0) + 1); }
          const leaderboard = [...byAdvisor.entries()].map(([id, count]) => ({ id, name: person(id), count })).sort((a, b) => b.count - a.count);
          const topCount = leaderboard[0]?.count || 1;
          const slices = [
            { label: "Pending", count: pendingCount, color: "#c98a1b" },
            { label: "Completed", count: completedCount, color: "#28613c" },
          ];
          let cursor = 0;
          const gradient = slices.map(s => { const pct = totalCount ? s.count / totalCount * 100 : 0; const seg = `${s.color} ${cursor}% ${cursor + pct}%`; cursor += pct; return seg; }).join(", ");
          return <section className="sd-tl-insights" aria-label="Branch bill insights">
            <div className="sd-metrics sd-tl-stats">
              <div className="sd-metric"><span>Total bills</span><strong>{totalCount}</strong><small>{dashboardScope === "self" ? "For your customers" : dashboardScope === "advisor" ? "Uploaded by " + person(advisor) : "In your branch"}</small></div>
              <div className="sd-metric"><span>Today&rsquo;s bills</span><strong>{todayCount}</strong><small>Submitted or drafted today</small></div>
              <div className="sd-metric"><span>Pending</span><strong>{pendingCount}</strong><small>Not finished yet, from any day</small></div>
              <div className="sd-metric"><span>Completed</span><strong>{completedCount}</strong><small>Paid, cancelled or no payment needed</small></div>
            </div>
            <div className="sd-tl-insights-grid">
              <div className="sd-tl-card">
                <h3>Bill status overview</h3>
                <div className="sd-tl-donut-wrap">
                  <div className="sd-tl-donut" style={{ background: totalCount ? `conic-gradient(${gradient})` : "var(--sd-line)" }}><div className="sd-tl-donut-hole"><strong>{totalCount}</strong><small>bills</small></div></div>
                  <ul className="sd-tl-legend">{slices.map(s => <li key={s.label}><i style={{ background: s.color }}/>{s.label}<b>{s.count}</b></li>)}</ul>
                </div>
              </div>
              {dashboardScope === "branch" && <div className="sd-tl-card">
                <h3>Advisors</h3>
                {leaderboard.length ? <div className="sd-advisor-list">{leaderboard.map(a => <div className="sd-trend" key={a.id}>
                  {profile.role === "team_leader" && a.id !== "unassigned" ? <button className="sd-trend-link" onClick={() => setAdvisor(a.id)}>{a.name}</button> : <span>{a.name}</span>}
                  <div className="sd-bar"><i style={{ width: (a.count / topCount * 100) + "%" }}/></div><strong>{a.count} bill{a.count === 1 ? "" : "s"}</strong>
                </div>)}</div> : <p className="sd-muted">No bills yet.</p>}
              </div>}
            </div>
          </section>;
        })()}
        {dashboardScope === "advisor" && <div className="sd-notice">Showing bills for {person(advisor)} only.<button onClick={() => setAdvisor("")}>Show all advisors <X size={14}/></button></div>}
        {customerFilter && <div className="sd-notice">Showing bills for one customer in this view.<button onClick={() => setCustomerFilter(null)}>Show all customers <X size={14}/></button></div>}<section className="sd-panel sd-ledger"><div className="sd-section-heading"><div><span className="sd-eyebrow">{profile.role === "cashier" && (tab === "overview" || tab === "daily") && !query.trim() ? "SUBMITTED " + analyticsDay : query.trim() && profile.role === "cashier" ? "SEARCH · ALL DATES" : tab === "bills" ? "ALL DATES · PERMANENT RECORDS" : "ALL DATES"}</span><h2>{onCancelTab ? cancelTab === "other_bills" ? "Counter sale & BP" : "Branch " + cancelDepartment : tab === "all_bills" ? "All bills" : isUploaderRole(profile.role) ? "My bills" : tab === "archive" ? "Archive" : tab === "receivables" ? "Receivables" : tab === "daily" ? "Daily report" : tab === "insurer_collections" ? "Insurer collections" : tab === "bills" ? "All bills" : profile.role === "cashier" ? "Pending bills" : metricNames[metric]}</h2></div><label className="sd-search"><Search size={18}/><input aria-label="Search bills" placeholder="Token, name, vehicle, VIN or invoice" value={query} onChange={e => setQuery(e.target.value)}/></label></div>
          {tlViews && <div className="sd-tl-tabs" role="group" aria-label="All bills view">{(["today_pending","past_pending","today_all","completed","all"] as AllBillsView[]).map(key => <button key={key} aria-pressed={allBillsView === key} onClick={() => setAllBillsView(key)}>{allBillsViewLabels[key]}<strong>{tlViews[key].length}</strong></button>)}</div>}
          <div className="sd-table-wrap"><table><thead><tr><th>Invoice / Customer</th><th>Token no.</th><th>Vehicle</th><th>Invoice / submitted</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>
            {profile.role === "cashier" ? (tab === "receivables" ? receivableGroups(rows, data.payments) : rows.map(b => [b])).map(renderCashierGroup)
              : tlViews ? groupCustomers(tlViews[allBillsView]).map(renderCustomerGroup)
              : sections ? billSections.map(key => sections[key].length ? <Fragment key={key}>
                  <tr className="sd-bill-section-heading"><td colSpan={7}>{billSectionLabels[key]}<span>{sections[key].reduce((n,g) => n+g.bills.length,0)} bill{sections[key].reduce((n,g) => n+g.bills.length,0) === 1 ? "" : "s"}</span></td></tr>
                  {sections[key].map(renderCustomerGroup)}
                </Fragment> : null) : customerGroups!.map(renderCustomerGroup)}
          </tbody></table></div>
          {!(tlViews ? tlViews[allBillsView].length : rows.length) && <div className="sd-empty"><FileText size={30}/><h3>No bills in this view.</h3><p>{isUploaderRole(profile.role) ? "Upload a PDF to send your first bill to the cashier." : profile.role === "cashier" ? query ? "Try a different search." : tab === "overview" ? "No pending submissions for this day. Search to find an earlier bill." : tab === "receivables" ? "Outstanding credit and insurance balances will appear here." : "Paid bills will appear here." : "Try another bill status, advisor, or search."}</p></div>}
          <footer className="sd-ledger-footer"><span>{tlViews ? tlViews[allBillsView].length : rows.length} matching bill{(tlViews ? tlViews[allBillsView].length : rows.length) === 1 ? "" : "s"}{tab === "bills" ? " · " + money(rows.reduce((sum,b) => sum+(isCancelled(b) ? 0 : b.amount_paise ?? 0),0)) + " extracted total" : ""}{query ? " · search filters rows only" : ""}</span><span>Snapshot {data.as_of ? dateTime(data.as_of) : "—"}</span></footer>
        </section>
      </>}
    </main>
    {uploadOpen && <UploadDialog onClose={() => { if (!batchLock.current && !feedback.lock.current) setUploadOpen(false); }} footer={<div className="sd-actions sd-upload-footer"><button className="sd-secondary" disabled={batchBusy || busy || needsRefresh || !files.some(f => !f.bills.length && (f.state === "selected" || f.state === "failed") && (f.file || f.stored))} onClick={() => void uploadFiles()}>Upload &amp; read all</button><button className="sd-primary" disabled={batchBusy || busy || needsRefresh || !files.some(submittable)} onClick={() => void submit()}>{submitLabel(files.filter(submittable))}</button>{needsRefresh && <button onClick={() => void perform(refreshStatus)}>Refresh status</button>}</div>}>
      <OperationStatus operation={feedback.operation}/>
      <header className="sd-upload-heading"><div><p>Choose a payment route for every bill. Save insurance or credit forms before submitting. Up to 10 PDFs · 10 MB each.</p></div>
        <label className="sd-upload-button"><Upload size={20}/>Add PDFs<input aria-label="Add PDFs" type="file" accept=".pdf,application/pdf" multiple disabled={batchBusy || busy} onChange={e => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }}/></label>
      </header>
      <p className="sd-upload-summary" role="status">{files.filter(submittable).length} ready · {files.filter(blocked).length ? files.filter(blocked).length + " cannot be submitted · " : ""}{files.filter(f => f.error).length} failed · {files.length} / 10 PDFs</p>
      <div className="sd-upload-queue">{files.map(f => <section className={"sd-queue-item" + (f.error ? " has-error" : "")} key={f.id}>
        <div className="sd-upload-file"><FileText size={19} aria-hidden="true"/><span><strong>{f.name}</strong><small>{f.state === "ready" && blocked(f) ? "Cannot be submitted" : ({ selected: "Ready to upload", uploading: "Uploading…", reading: "Reading bill details…", ready: "Ready for review", failed: "Failed", submitting: "Submitting…" })[f.state]}</small></span><button disabled={batchBusy || busy} aria-label={"Remove " + f.name} onClick={() => void removeFile(f)}><X size={16}/></button></div>
        {f.state === "uploading" && <><progress aria-label={"Uploading " + f.name} max={100} value={f.progress}/><small>{f.progress}% uploaded</small></>}
        {f.state === "reading" && <progress aria-label={"Reading " + f.name}/> }
        {f.error && <p className="sd-warning" role="alert">{f.error}</p>}
        <div className="sd-actions">
          {f.localUrl && !f.bills.length && <a href={f.localUrl + "#page=1"} target="_blank" rel="noreferrer">View PDF</a>}
          {f.state === "failed" && !f.file && <label className="sd-upload-button">Reselect PDF<input aria-label={"Reselect " + f.name} type="file" accept=".pdf,application/pdf" disabled={batchBusy || busy} onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (!file) return; const result = selectFiles([], [file]); if (result.errors.length) { setNotice(result.errors.join(" ")); return; } if (file.name !== f.name) { setNotice("Select the original file with the same name."); return; } const localUrl = URL.createObjectURL(file); localUrls.current.set(f.id, localUrl); updateFile(f.id, { file, localUrl, stored: false, identity: fileIdentity(file), state: "selected", error: undefined }); }}/></label>}
          {f.error && (f.file || f.stored || f.bills.length > 0) && <button disabled={batchBusy || busy} onClick={() => void (f.bills.length ? submit(f) : uploadFiles(f))}>Retry {f.bills.length ? "submission" : "processing"}</button>}
        </div>
      </section>)}</div>
      <div className="sd-customer-review">{groupCustomers(preview).map(group => <section className="sd-customer-group" key={group.id} aria-label={`Review ${group.name}`}>
        <h3>{group.name}</h3><p>{group.reference ? `Customer ID ${group.reference} · ` : ""}{group.bills.length} bill{group.bills.length === 1 ? "" : "s"} · {[...new Set(group.bills.map(b => b.vehicle_no_display).filter(Boolean))].join(", ")}</p>
        {group.bills.map(b => <article className="sd-review-card" key={b.id}>
          <div className="sd-review-meta"><span className="sd-bill-type">{billType(b)}</span><small>{b.uploads?.original_filename} · Pages {b.page_from}–{b.page_to}</small></div>
          <div className="sd-review-heading"><div><small>Invoice</small><h3 className="sd-review-reference">{b.invoice_reference || "Invoice number not read"}</h3></div><div className="sd-review-amount"><small>Bill amount</small><strong>{billAmount(b)}</strong></div></div>
          <div className="sd-review-customer"><small>Customer</small><strong>{b.customer_name || "Customer not read"}</strong></div>
          <dl className="sd-review-fields"><div><dt>Vehicle</dt><dd>{b.vehicle_no_display || "Vehicle not read"}</dd></div><div><dt>Invoice date</dt><dd>{b.invoice_date || "Date not read"}</dd></div></dl>
          {submissionProblem(b) ? <p className="sd-warning sd-blocked" role="alert">{submissionProblem(b)}</p> : <>
          {!isSupportingNote(b) && <PaymentRoutePicker bill={b} busy={busy || batchBusy || needsRefresh} onChoose={route => choosePaymentRoute(b, route)}/>}
          {!isSupportingNote(b) && <BillGroupDeclare joins={Boolean(joins(b))} value={billGroupChoice[b.id]} disabled={batchBusy || busy} onChange={decl => setBillGroupChoice(current => ({ ...current, [b.id]: decl }))}/>}
          <ReplacementQuestion draft={data.bills.find(x => x.id === b.id) ?? b} snapshot={data} value={replacementChoice[b.id]} disabled={batchBusy || busy} onChange={choice => setReplacementChoice(current => ({ ...current, [b.id]: choice }))}/>
          <label>Token number (optional)<input value={tokens[b.id] ?? b.token_number ?? ""} onChange={e => setTokens(current => ({ ...current, [b.id]: e.target.value }))} maxLength={30} placeholder="Enter token from your token machine" disabled={batchBusy || busy}/></label>
          <small className="sd-review-evidence">{b.amount_evidence}</small>
          {b.extraction_issues.map(issue => <p className="sd-warning" key={issue}>{issue}</p>)}</>}
          <div className="sd-actions"><button onClick={() => { setSelectedId(b.id); void openPdf(b); }}><Eye size={16}/>View bill</button><button className="sd-danger" disabled={batchBusy || busy} onClick={() => void deleteBill(b)}><Trash2 size={16}/>Delete draft</button></div>
        </article>)}
      </section>)}</div>
      {!files.length && <p>No PDFs selected. Uploaded drafts are restored here after a reload.</p>}

      {notice && <p role="status" className="sd-notice">{notice.includes("WhatsApp") && <WhatsAppIcon/>}{notice}</p>}
    </UploadDialog>}
    {selected && <BillDialog bill={selected} onClose={() => { if (feedback.lock.current || batchLock.current) return; pdfRequest.current++; setSelectedId(null); setPdfUrl(""); setPdfLoading(false); setPdfError(""); }}><OperationStatus operation={feedback.operation}/>{profile.role === "accounts_head" ? <div className="sd-detail-heading"><h2>{selected.customer_name || "Customer not read"}</h2><p>{[selected.vehicle_no_display, "Submitted " + longDate(submittedDay(selected))].filter(Boolean).join(" · ")}</p></div> : <div className="sd-detail-heading"><span className="sd-eyebrow">{compactBill ? "SERVICE REQUEST" : "ORIGINAL BILL & ACTIVITY"}</span><h2>{selected.invoice_reference || "Invoice review"}</h2><p>{selected.customer_name} · {selected.vehicle_no_display}</p></div>}
      {pdfLoading && <p role="status">Loading PDF…</p>}{pdfError && <div role="alert" className="sd-warning">{pdfError}<button onClick={() => void openPdf(selected)}>Retry PDF</button></div>}
      {pdfUrl && <div className="sd-pdf"><a href={pdfUrl + "#page=" + (demo || !selected.uploads?.confirmed_at ? selected.page_from : 1)} target="_blank" rel="noreferrer">Open original PDF in a new tab to print ↗</a><iframe onLoad={() => { performance.measure("pdf-display", pdfDisplayStart.current); setPdfLoading(false); }} title="Original bill PDF" src={pdfUrl + "#page=" + (demo || !selected.uploads?.confirmed_at ? selected.page_from : 1)}/></div>}
      {profile.role === "accounts_head" ? <AccountsBill bill={selected} snapshot={data} state={accountsState(selected)} others={selectedGroup?.bills ?? []} pdfLoading={pdfLoading} person={person} onViewPdf={() => void openPdf(selected)} onOpenBill={selectBill} timeline={timeline}
        replacement={<ReplacementNotice bill={selected} snapshot={data} onSelect={selectBill}/>}
        approval={!isSupportingNote(selected) && selected.settlement ? <ApprovalPanel key={selected.id + ":" + (selected.settlement?.revision || 0) + ":" + (selected.payment_route || "")} bill={selected} snapshot={{ ...data, bills: [...new Map([...preview, ...data.bills].map(b => [b.id, b])).values()] }} actor={profile} busy={busy || needsRefresh} onSubmit={action} demo={demo} onViewBill={bill => { selectBill(bill.id); void openPdf(bill); }}/> : null}
        paymentForm={recordablePayers(selected, data.payments, profile).length > 0 ? <SettlementPanel key={"accounts:" + selected.id} bill={selected} snapshot={data} actor={profile} busy={busy || needsRefresh} onSubmit={action} onOpenBill={selectBill}/> : null}/> : <>
      {!compactBill && <><div className="sd-detail-totals sd-full-total"><div><small>Service bill amount · from PDF</small><strong>{billAmount(selected)}</strong></div><span className={"sd-status " + (isSupportingNote(selected) ? "is-note" : isPaid(selected,data.payments) ? "is-paid" : "")}>{billState(selected)}</span></div>
      <dl className="sd-details"><div><dt>Token number</dt><dd>{selected.token_number || "Not assigned"}</dd></div><div><dt>Original file</dt><dd>{selected.uploads?.original_filename || "—"}</dd></div><div><dt>Document type</dt><dd>{billType(selected)}</dd></div><div><dt>Job / repair reference</dt><dd>{selected.job_card_reference || "Not read"}</dd></div><div><dt>Customer ID from PDF</dt><dd>{selected.customer_reference || "Not stated / not read"}</dd></div><div><dt>Customer / vehicle owner</dt><dd>{selected.customer_name || "Not read"}</dd></div><div><dt>Billed to</dt><dd>{selected.field_confidence?.document?.billedTo || selected.customer_name || "Not read"}</dd></div><div><dt>Invoice date</dt><dd>{selected.invoice_date || "Not read"}</dd></div><div><dt>VIN</dt><dd>{selected.vin || "Not read"}</dd></div><div><dt>Uploaded by</dt><dd>{selected.reference_file ? "Local PDF import" : person(selected.uploaded_by)}</dd></div><div><dt>Approved by</dt><dd>{selected.approval_status === "approved" ? person(selected.approved_by) : isSupportingNote(selected) ? "Supporting note — no collection" : isCancelled(selected) ? "Cancelled" : "Awaiting cashier"}</dd></div><div><dt>PDF pages</dt><dd>{selected.page_from}–{selected.page_to}</dd></div><div><dt>Status</dt><dd>{billState(selected)}</dd></div></dl>
      <div className="sd-extraction"><strong>Read directly from PDF</strong><p>{selected.amount_evidence || "No readable total found"}</p>{selected.field_confidence?.document?.typeEvidence && <p>{selected.field_confidence.document.typeEvidence}</p>}<small>{isSupportingNote(selected) ? "Supporting service note. No monetary total is stated; this document is retained with the customer’s bills and excluded from financial totals." : "Invoice totals come from the PDF. Collections and approved arrangements are recorded separately."}</small></div>
      {selected.extraction_issues.map(issue => <p className="sd-warning" key={issue}>{issue}</p>)}</>}
      {draftProblem && <p className="sd-warning sd-blocked" role="alert">{draftProblem}</p>}
      {!draftProblem && isUploaderRole(profile.role) && selected.uploaded_by === profile.id && !selected.uploads?.confirmed_at && <label>Token number (optional)<input value={tokens[selected.id] ?? selected.token_number ?? ""} onChange={e => setTokens(current => ({ ...current, [selected.id]: e.target.value }))} maxLength={30} placeholder="Enter token from your token machine" disabled={batchBusy || busy}/></label>}
      <div className="sd-actions">{compactCashier && !demo && selected.settlement?.kind === "insurance" ? <a className="sd-secondary" href={`/api/bills/${selected.id}/approved-pdf`} target="_blank" rel="noreferrer"><FileText size={16}/>View bill</a> : <button className="sd-secondary" disabled={pdfLoading} onClick={() => void openPdf(selected)}><FileText size={16}/>{compactBill ? "View bill" : "View original PDF"}</button>}
        {!draftProblem && isUploaderRole(profile.role) && selected.uploaded_by === profile.id && !selected.uploads?.confirmed_at && <button className="sd-primary" disabled={busy || batchBusy} onClick={() => void submit()}>{submitLabel(files.filter(submittable))}</button>}
        {isUploaderRole(profile.role) && selected.uploaded_by === profile.id && !selected.uploads?.confirmed_at && selected.approval_status === "pending" && <button className="sd-danger" disabled={busy || batchBusy} onClick={() => void deleteBill(selected)}><Trash2 size={16}/>Delete bill</button>}
        <CancelBillButton bill={selected} snapshot={data} actor={profile} busy={busy || needsRefresh} onSubmit={action}/>
        {!demo && profile.role === "super_admin" && selected.approval_status === "pending" && selected.amount_paise === null && !isSupportingNote(selected) && <button disabled={busy} onClick={() => void action({action:"reextract",target:selected.id})}>Re-read original PDF</button>}
      </div>
      <ReplacementNotice bill={selected} snapshot={data} onSelect={selectBill}/>
      {!draftProblem && !isSupportingNote(selected) && !isCancelled(selected) && isUploaderRole(profile.role) && selected.uploaded_by === profile.id && <PaymentRoutePicker bill={selected} busy={busy || batchBusy || needsRefresh} onChoose={route => choosePaymentRoute(selected, route)}/>}
      {!draftProblem && !isSupportingNote(selected) && isUploaderRole(profile.role) && selected.uploaded_by === profile.id && !selected.uploads?.confirmed_at && <BillGroupDeclare joins={Boolean(joins(selected))} value={billGroupChoice[selected.id]} disabled={batchBusy || busy} onChange={decl => setBillGroupChoice(current => ({ ...current, [selected.id]: decl }))}/>}
      {!draftProblem && isUploaderRole(profile.role) && selected.uploaded_by === profile.id && !selected.uploads?.confirmed_at && <ReplacementQuestion draft={selected} snapshot={data} value={replacementChoice[selected.id]} disabled={batchBusy || busy} onChange={choice => setReplacementChoice(current => ({ ...current, [selected.id]: choice }))}/>}
      {isBillGroupWaiting(selected) && !isCancelled(selected) && <section className="sd-related"><h3>Waiting on other bills</h3><p>Declared {selected.group!.declared_total} invoice{selected.group!.declared_total === 1 ? "" : "s"} for this customer · {selected.group!.declared_departments.map(d => billGroupDepartmentLabels[d] || d).join(", ")}</p>{isUploaderRole(profile.role) && selected.uploaded_by === profile.id && <button disabled={busy} onClick={() => releaseGroup(selected.group!.id)}>Release to cashier anyway</button>}</section>}
      {reviewer && recordablePayers(selected, data.payments, profile).length > 0 && <SettlementPanel key={"leader:" + selected.id + payNow} bill={selected} snapshot={data} actor={profile} busy={busy || needsRefresh} onSubmit={action} onOpenBill={selectBill} compact open={payNow}/>}
      {!isSupportingNote(selected) && !isUploaderRole(profile.role) && !compactCashier && (profile.role !== "bp_team_leader" || reviewer) && <ApprovalPanel key={selected.id + ":" + (selected.settlement?.revision || 0) + ":" + (selected.payment_route || "")} bill={selected} snapshot={{ ...data, bills: [...new Map([...preview, ...data.bills].map(b => [b.id, b])).values()] }} actor={profile} busy={busy || needsRefresh} onSubmit={action} demo={demo} onViewBill={bill => { selectBill(bill.id); void openPdf(bill); }}/>}
      {compactCashier && <section className="sd-cashier-summary">
        <dl className="sd-form-details"><div><dt>Customer contact</dt><dd>{selected.customer_phone || selected.field_confidence?.document?.customerPhone || 'Not recorded'}</dd></div><div><dt>Token</dt><dd>{selected.token_number || '—'}</dd></div><div><dt>TL approval</dt><dd>{selected.settlement!.approved_name}{selected.settlement!.approved_title && selected.settlement!.approved_title !== "Team Leader" ? " · " + selected.settlement!.approved_title : ""}</dd></div><div><dt>Customer due before release</dt><dd>{money(Math.max(0, selected.settlement!.kind === 'insurance' ? payerBalance(selected, data.payments) || 0 : (balance(selected, data.payments) || 0) - (selected.credit_limit_paise || 0)))}</dd></div></dl>
        {!selected.settlement!.acknowledged_at && <button disabled={busy || needsRefresh} onClick={() => void action({ action: 'acknowledge_request', requestId: crypto.randomUUID(), settlementId: selected.settlement!.id, revision: selected.settlement!.revision })}>Accept TL-approved terms</button>}
      </section>}
      {compactBill && <PaymentsTaken bill={selected} snapshot={data} person={person}/>}
      {["cashier", "super_admin"].includes(profile.role) && selected.uploads?.confirmed_at && !isCancelled(selected) && !isSupportingNote(selected) && <SettlementPanel key={selected.id} bill={selected} snapshot={data} actor={profile} busy={busy || needsRefresh} onSubmit={action} onOpenBill={selectBill} compact={compactCashier}/>}
      {profile.role === "cashier" && cashierAccessible(selected) && !isCancelled(selected) && selected.amount_paise === 0 && !isPaid(selected, data.payments) && <button disabled={busy} onClick={() => void action({ action: "collect", target: selected.id, method: "Cash" })}>Clear zero-value invoice</button>}
      {profile.role === "cashier" && selected.uploads?.confirmed_at && !selected.gate_completed && (compactCashier || releaseCleared(selected, data.payments)) && <section className="sd-related"><h3>Vehicle gate pass</h3>{compactCashier && !releaseCleared(selected, data.payments) && <small>Accept the TL approval and collect any required customer payment to issue the pass.</small>}{!compactCashier && <p>All submitted bills for this customer and vehicle must be paid or covered by a recorded release arrangement.</p>}<details className="sd-disclosure" open={compactCashier ? undefined : true}><summary>Gate-pass document details</summary>{sameVehicleBills(selected, data.bills).filter(b => !b.gate_completed).map(b => <div className="sd-gate-fields" key={b.id}><label>R.O./W.O. No. · {b.invoice_reference}<input maxLength={100} disabled={busy} value={gateDocuments[b.id]?.jobNumber ?? b.job_card_reference ?? ""} onChange={e => setGateDocuments(current => ({ ...current, [b.id]: { jobNumber: e.target.value, jobDate: current[b.id]?.jobDate || "" } }))}/></label><label>R.O./W.O. date<input type="date" disabled={busy} value={gateDocuments[b.id]?.jobDate || indiaDate()} onChange={e => setGateDocuments(current => ({ ...current, [b.id]: { jobNumber: current[b.id]?.jobNumber ?? b.job_card_reference ?? "", jobDate: e.target.value } }))}/></label></div>)}</details><label><span className="sd-whatsapp-label"><WhatsAppIcon/>Customer WhatsApp number</span><input type="tel" autoComplete="off" placeholder="Enter customer WhatsApp number" maxLength={40} disabled={busy} value={phoneFor(selected)} onChange={e => { setPhones(current => ({ ...current, [selected.id]: e.target.value })); setGateLinks(current => ({ ...current, [selected.id]: "" })); setGateQr(current => ({ ...current, [selected.id]: "" })); }}/></label><div className="sd-actions"><button className="sd-primary" disabled={demo || busy || needsRefresh || !releaseCleared(selected, data.payments)} onClick={() => issueGatePass(selected)}><WhatsAppIcon/>Issue gate pass</button>{gatePages[selected.id] && <a className="sd-secondary" href={gatePages[selected.id]} target="_blank" rel="noreferrer">View / print gate pass</a>}{gateQr[selected.id] && <button type="button" className="sd-secondary" onClick={() => void copyGateQr(selected)}>Copy QR image</button>}{gateQr[selected.id] && <a className="sd-secondary" href={gateQr[selected.id]} download={`gate-pass-${selected.id}.png`}>Download QR image</a>}{gateLinks[selected.id] && <a className="sd-whatsapp-action" href={gateLinks[selected.id]} target="_blank" rel="noreferrer" aria-label="Open gate pass in WhatsApp"><WhatsAppIcon/></a>}</div></section>}
      {selected.gate_completed && <p className="sd-muted">Vehicle exit already recorded for this bill.</p>}
      {isCancelled(selected) && <p className="sd-warning">Cancelled by {person(selected.cancelled_by ?? null)} on {new Date(selected.cancelled_at!).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}: {selected.cancellation_reason}</p>}
      {!compactBill && <><h3>Collection history</h3>{data.payments.filter(p => p.bill_id === selected.id && !p.is_archived).map(p => <div className="sd-payment" key={p.id}><div><strong>{money(p.amount_paise)}</strong><small>{dateTime(p.occurred_at)} · {person(p.recorded_by)} · {p.method} · {p.source !== "reversal" ? (p.payer === "insurer" ? "Insurer collection" : "Customer collection") : "Collection reversed"}</small>{p.transaction_id && <small>{paymentReferenceLabel(p.method) || "Transaction ID"}: {p.transaction_id}</small>}{p.collection_id && <small>Collection: {p.collection_id}</small>}{handoverNote(p, data.payments, person) && <small>{handoverNote(p, data.payments, person)}</small>}{p.reason && <p>{p.reason}</p>}</div>{profile.role === "super_admin" && p.source !== "reversal" && !data.payments.some(r => r.reversal_of === p.id) && <button disabled={busy} onClick={() => { const reason = window.prompt("Why is this payment entry incorrect? This is a correction, not a customer refund."); if (reason) void action({ action: "reverse", target: p.id, reason }); }}>Reverse entry</button>}</div>)}
      {!isSupportingNote(selected) && !data.payments.some(p => p.bill_id === selected.id && !p.is_archived) && <p className="sd-muted">No collection recorded. An invoice alone does not confirm payment.</p>}
      {selectedGroup && !(profile.role === "cashier" && selected.uploads?.confirmed_at && !isSupportingNote(selected)) && <section className="sd-related"><h3>This customer’s bills</h3><p>{selectedGroup.name}{selectedGroup.reference ? " · Customer ID " + selectedGroup.reference : ""}</p><strong>{selectedGroup.bills.length} bill{selectedGroup.bills.length === 1 ? "" : "s"} · {selectedGroup.bills.some(b => b.amount_paise !== null) ? money(selectedGroup.total) + " stated invoice value" : "No monetary total stated"}{selectedGroup.missingAmounts > 0 ? " (some totals unread)" : ""}</strong><small>All accessible bills, including those awaiting approval.</small>{selectedGroup.bills.map(b => <button key={b.id} aria-current={b.id === selected.id ? "true" : undefined} onClick={() => { selectBill(b.id); }}><span>{b.invoice_reference || "Invoice not read"}<small>{billType(b)}</small><small>{b.invoice_date || "Date not read"} · {b.vehicle_no_display || "Vehicle not read"}</small></span><strong>{billAmount(b)}</strong><ChevronRight size={15}/></button>)}</section>}
      <h3>Bill timeline</h3>{timeline}
      </>}
      {compactBill && <div className="sd-actions"><button disabled={busy || batchBusy} onClick={() => selectBill(null)}>Close</button></div>}
      </>}
      {refreshError && <p className="sd-warning" role="alert">{refreshError}</p>}
      {(needsRefresh || refreshError) && <button disabled={busy} onClick={() => void perform(refreshStatus)}>Refresh status</button>}
      {notice && <p className="sd-alert" role="status">{notice.includes("WhatsApp") && <WhatsAppIcon/>}{notice}</p>}
    </BillDialog>}
    {paymentForm && paymentBill && isUploaderRole(profile.role) && <DeskDialog title={paymentForm.kind === "insurance" ? "Insurer form" : "Credit form – service"} label={paymentForm.kind === "insurance" ? "Insurer form" : "Credit form – service"} closeLabel="Close payment form" onClose={() => { if (!feedback.lock.current) setPaymentForm(null); }}>
      <OperationStatus operation={feedback.operation}/>
      <ApprovalPanel key={paymentBill.id + ":" + paymentForm.kind + ":" + (paymentBill.settlement?.revision || 0)} bill={paymentBill} snapshot={{ ...data, bills: [...new Map([...preview, ...data.bills].map(b => [b.id, b])).values()] }} actor={profile} busy={busy || needsRefresh} onSubmit={action} demo={demo} initialKind={paymentForm.kind} formOnly onSaved={() => setPaymentForm(null)}/>
      {notice && <p role="status" className="sd-notice">{notice}</p>}
    </DeskDialog>}
  </div>;
}

function BillDialog({ bill, onClose, children }: { bill: DeskBill; onClose: () => void; children: React.ReactNode }) {
  return <DeskDialog title={bill.invoice_reference || "Bill details"} label={"Bill " + (bill.invoice_reference ?? "")} closeLabel="Close bill details" onClose={onClose}>{children}</DeskDialog>;
}
function UploadDialog({ onClose, children, footer }: { onClose: () => void; children: React.ReactNode; footer: React.ReactNode }) {
  return <DeskDialog title="Upload bills" label="Upload and review bills" closeLabel="Close upload dialog" onClose={onClose} footer={footer} upload>{children}</DeskDialog>;
}

const billGroupDepartmentLabels: Record<string, string> = { service_advisor: "Service advisor", service_advisor_bp: "Service advisor BP", accessories: "Accessories", counter_sale: "Counter sale" };
function BillGroupDeclare({ joins, value, disabled, onChange }: { joins: boolean; value: BillGroupDeclaration | undefined; disabled: boolean; onChange: (value: BillGroupDeclaration) => void }) {
  if (joins) return <p className="sd-joins">Another department is waiting for this car&rsquo;s bill. This one will join it when you submit.</p>;
  // The usual count is this bill plus one from each department ticked. It can still be changed.
  return <fieldset className="sd-bill-group-declare" disabled={disabled}>
    <legend>Does this customer have other bills (service, body &amp; paint, accessories, or counter sale)?</legend>
    <div className="sd-actions">
      <button type="button" aria-pressed={value?.hasOtherBills === false} onClick={() => onChange({ hasOtherBills: false })}>No, this is the only bill</button>
      <button type="button" aria-pressed={value?.hasOtherBills === true} onClick={() => onChange({ hasOtherBills: true, departments: value?.departments ?? [], totalCount: value?.totalCount })}>Yes, there are other bills</button>
    </div>
    {value?.hasOtherBills && <>
      <label>Total invoices for this customer<input type="number" min={2} max={10} value={value.totalCount ?? ""} onChange={e => onChange({ ...value, totalCount: e.target.value ? Number(e.target.value) : undefined })}/></label>
      <div className="sd-bill-group-departments">{billGroupDepartments.map(d => <label key={d}><input type="checkbox" checked={value.departments?.includes(d) ?? false} onChange={e => { const existing = value.departments ?? []; onChange({ ...value, departments: e.target.checked ? [...existing, d] : existing.filter(v => v !== d), totalCount: !value.totalCount || value.totalCount === existing.length + 1 ? (e.target.checked ? existing.length + 2 : existing.length > 1 ? existing.length : undefined) : value.totalCount }); }}/>{billGroupDepartmentLabels[d]}</label>)}</div>
    </>}
  </fieldset>;
}
function BillRow({ bill: b, state, outstanding, uploader, grouped, onSelect }: { bill: DeskBill; state: string; outstanding?: number | null; uploader: string; grouped?: boolean; onSelect: (id: string) => void }) {
  return <tr key={b.id} className={grouped ? "sd-grouped-bill" : undefined}><td><button className="sd-invoice" onClick={() => { onSelect(b.id); }}>{b.invoice_reference || "Needs readable invoice"}</button><small>{b.customer_name || "Billed party not read"}</small><small className="sd-bill-type">{billType(b)}</small><small>{b.uploads?.original_filename}</small></td><td><strong>{b.token_number || "—"}</strong></td><td>{b.vehicle_no_display || "Not read"}<small>{b.reference_file ? "Local PDF import" : uploader}</small></td><td>{b.invoice_date || "Not read"}<small>Submitted {submittedDay(b) || "—"}</small></td><td className="sd-money">{billAmount(b)}{outstanding !== null && outstanding !== undefined && outstanding > 0 && <small>{money(outstanding)} outstanding</small>}</td><td><span className={"sd-status " + statusClass(b, state)}>{state}</span></td><td><button aria-label="Open invoice" onClick={() => { onSelect(b.id); }}><ChevronRight size={16}/></button></td></tr>;
}
