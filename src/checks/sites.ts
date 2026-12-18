import { isIP } from "node:net";
import { connect, type ConnectionOptions } from "node:tls";
import type { Thresholds } from "../config.ts";
import { makeFinding, type Finding, type Severity } from "../findings.ts";

/**
 * The Site Prober. For each URL it sends one GET (and one retry when that fails), reads the
 * status, the latency and the body, and asks the server for its TLS certificate. Plain code
 * turns the answers into Findings and into one measurement record per URL; no model is involved.
 * It only ever sends GET.
 */

export type SiteFindingKind = "site-down" | "site-error" | "tunnel-down" | "no-backend" | "slow" | "tls-expiring";

export type SiteThresholds = Pick<Thresholds, "siteTimeoutSeconds" | "siteSlowP95Ms" | "certExpiryDays">;

/** Site findings are about no cluster: this is what they carry in `Finding.cluster`. */
export const SITES_SCOPE = "sites";

/** The `slow` rule looks at this many of a URL's latest good probes, this one included. */
export const SLOW_WINDOW_SAMPLES = 20;
/** With fewer samples than this there is no percentile worth the name, and `slow` does not fire. */
export const SLOW_MIN_SAMPLES = 5;

const DAY_MS = 86_400_000;
const RETRY_DELAY_MS = 1000;
/** An error page is a few KiB. A body is searched this far and no further. */
const BODY_SCAN_CHARS = 65_536;
const REQUEST_HEADERS = { accept: "text/html,*/*;q=0.8", "user-agent": "nst-night-shift (site prober)" };

// --- what is injected ---

/** The part of a fetch `Response` the prober reads. */
export interface SiteResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface SiteRequest {
  readonly method: "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: "follow";
  readonly signal: AbortSignal;
}

/** The global `fetch` fits. Tests pass a fake. */
export type SiteFetch = (url: string, init: SiteRequest) => Promise<SiteResponse>;

export interface TlsTarget {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
}

export interface TlsInfo {
  /** The certificate's `notAfter`, as an ISO time. */
  readonly validTo: string;
}

/** Reads the certificate a server presents. Rejects with a `TlsProbeError` when it cannot. */
export type TlsProbe = (target: TlsTarget) => Promise<TlsInfo>;

export class TlsProbeError extends Error {
  /** A code, never a raw message: `CERT_HAS_EXPIRED`, `ECONNREFUSED`, `timeout after 10 s`. */
  readonly reason: string;

  constructor(reason: string, options?: ErrorOptions) {
    super(`TLS probe failed: ${reason}`, options);
    this.name = "TlsProbeError";
    this.reason = reason;
  }
}

export interface SiteProbeOptions {
  /** Default: the global `fetch`. */
  readonly fetch?: SiteFetch;
  /** Default: `nodeTlsProbe()`. */
  readonly tlsProbe?: TlsProbe;
  /** A monotonic clock in milliseconds, for latency. Default: `performance.now()`. */
  readonly clock?: () => number;
  /** The pause before the one retry. Default: 1 s. */
  readonly retryDelayMs?: number;
}

// --- what comes out ---

/** One probe of one URL. The Reporter adds these up into uptime; a later tick reads them back as `history`. */
export interface SiteMeasurement {
  readonly url: string;
  /** ISO time of the tick, the same as the `firstSeen` of its findings. */
  readonly timestamp: string;
  /** The HTTP status of the last attempt, after redirects. Null when there was no answer. */
  readonly status: number | null;
  /** Milliseconds from the request to the end of the body, for the last attempt. Null when there was no answer. */
  readonly latencyMs: number | null;
  /** Whole days until the certificate expires, rounded down. Null for an http URL or when the certificate could not be read. */
  readonly tlsDaysLeft: number | null;
  /** The site answered with a status under 500. A 4xx counts as up: the server is there and answering. */
  readonly ok: boolean;
}

export interface SiteCheckContext {
  /** The time of the tick. It becomes `firstSeen` and every measurement's `timestamp`. */
  readonly now: Date;
  readonly thresholds: SiteThresholds;
  /**
   * Measurements from earlier ticks, any URLs, in any order. The prober keeps no state, so
   * this is the only source of a p95: without it the `slow` rule never fires.
   */
  readonly history?: readonly SiteMeasurement[];
}

export interface SiteProbeResult {
  readonly findings: Finding[];
  /** One per URL, in the order the URLs were given. */
  readonly measurements: SiteMeasurement[];
}

// --- small helpers ---

function finding(
  context: SiteCheckContext,
  kind: SiteFindingKind,
  severity: Severity,
  subject: string,
  detail: string,
): Finding {
  return makeFinding({ cluster: SITES_SCOPE, kind, severity, subject, detail, firstSeen: context.now });
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function seconds(ms: number): string {
  return `${String(ms / 1000)} s`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Why a request failed, as a code: the first `code` on the error or its causes (`fetch` wraps
 * the system error in a `TypeError`), else the error's name. Never the message.
 */
function errorCode(error: unknown): string {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code !== "") {
      return code;
    }
    current = current.cause;
  }
  return error instanceof Error ? error.name : "error";
}

/** What a site's findings are filed under: `site/<host><path>`, with no path for the root. */
export function siteSubject(url: string): string {
  if (!URL.canParse(url)) {
    return `site/${url}`;
  }
  const { host, pathname, search } = new URL(url);
  return `site/${host}${pathname === "/" ? "" : pathname}${search}`;
}

// --- reading an answer ---

export interface SiteProblem {
  readonly kind: "site-error" | "tunnel-down" | "no-backend";
  readonly detail: string;
}

/** What Cloudflare means by each origin error it answers with. */
const CLOUDFLARE_ORIGIN_ERRORS = new Map<number, string>([
  [520, "the origin sent an empty or unexpected response"],
  [521, "the origin refused the connection"],
  [522, "the connection to the origin timed out"],
  [523, "the origin is unreachable"],
  [524, "the origin took too long to answer"],
  [525, "the TLS handshake with the origin failed"],
  [526, "the origin's certificate is not valid"],
]);

const HTML_TAG = /<[^<>]*>/g;
/** `Error code: 1033`, `error code: 1033`, `Error 1033`, `Error code 522`. */
const CLOUDFLARE_ERROR_CODE = /\berror(?: code)?:? (1\d{3}|5[23]\d)\b/i;
const CLOUDFLARE_NAME = /cloudflare/i;
const TRAEFIK_NO_BACKEND = /no available server/i;

/**
 * What is wrong with an answer, or undefined when nothing is. Only a 5xx is a problem.
 *
 * - `tunnel-down`: HTTP 530, or a Cloudflare page with error 1033. Cloudflare has no tunnel to send the request down.
 * - `no-backend`: HTTP 503 with the body `no available server`, which Traefik sends for a service with no ready pod.
 * - `site-error`: every other 5xx. For a Cloudflare 520 to 526 the detail says what Cloudflare saw at the origin.
 *
 * A code in the body counts only when the answer is from Cloudflare (its `server` or `cf-ray`
 * header, or its name in the body), so an application's own `Error 1045` is not taken for one.
 */
export function classifyResponse(status: number, headers: SiteResponse["headers"], body: string): SiteProblem | undefined {
  if (status < 500) {
    return undefined;
  }
  const raw = body.slice(0, BODY_SCAN_CHARS);
  const text = raw.replaceAll(HTML_TAG, " ").replaceAll(/\s+/g, " ");
  const viaCloudflare =
    CLOUDFLARE_NAME.test(headers.get("server") ?? "") || headers.get("cf-ray") !== null || CLOUDFLARE_NAME.test(raw);
  const match = viaCloudflare || status === 530 ? CLOUDFLARE_ERROR_CODE.exec(text) : null;
  const code = match === null ? undefined : Number(match[1]);
  const http = `HTTP ${String(status)}`;

  if (code === 1033) {
    return { kind: "tunnel-down", detail: `${http}, Cloudflare error 1033: the tunnel has no connected cloudflared` };
  }
  if (status === 530) {
    const error = code !== undefined && code >= 1000 ? `, Cloudflare error ${String(code)}` : "";
    return { kind: "tunnel-down", detail: `${http}${error}: Cloudflare cannot reach the origin` };
  }
  if (status === 503 && TRAEFIK_NO_BACKEND.test(text)) {
    return { kind: "no-backend", detail: `${http} "no available server": Traefik has no ready pod behind this route` };
  }
  const meaning = viaCloudflare ? CLOUDFLARE_ORIGIN_ERRORS.get(status) : undefined;
  return { kind: "site-error", detail: meaning === undefined ? http : `${http} from Cloudflare: ${meaning}` };
}

// --- one request ---

type Attempt =
  | {
      readonly answered: true;
      readonly status: number;
      readonly latencyMs: number;
      readonly problem: SiteProblem | undefined;
    }
  | { readonly answered: false; readonly reason: string };

type Probing = Required<SiteProbeOptions> & { readonly timeoutMs: number };

class ProbeTimeoutError extends Error {}

/** One GET, with the status, the headers and the whole body inside the timeout. It never rejects. */
async function attempt(url: string, probing: Probing): Promise<Attempt> {
  const controller = new AbortController();
  const started = probing.clock();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A race as well as the abort signal: a fetch that ignores the signal must not hold the tick up.
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ProbeTimeoutError());
      controller.abort();
    }, probing.timeoutMs);
  });
  const request = async (): Promise<Attempt> => {
    const response = await probing.fetch(url, {
      method: "GET",
      headers: REQUEST_HEADERS,
      redirect: "follow",
      signal: controller.signal,
    });
    const body = await response.text();
    return {
      answered: true,
      status: response.status,
      latencyMs: Math.round(probing.clock() - started),
      problem: classifyResponse(response.status, response.headers, body),
    };
  };
  try {
    return await Promise.race([request(), timeout]);
  } catch (error) {
    const reason = error instanceof ProbeTimeoutError ? `timeout after ${seconds(probing.timeoutMs)}` : errorCode(error);
    return { answered: false, reason };
  } finally {
    clearTimeout(timer);
  }
}

function isHealthy(result: Attempt): boolean {
  return result.answered && result.problem === undefined;
}

interface Probe {
  readonly last: Attempt;
  readonly retried: boolean;
}

/** One attempt, and one more when the first got no answer or a 5xx. The second is the one that counts. */
async function probe(url: string, probing: Probing): Promise<Probe> {
  const first = await attempt(url, probing);
  if (isHealthy(first)) {
    return { last: first, retried: false };
  }
  await sleep(probing.retryDelayMs);
  return { last: await attempt(url, probing), retried: true };
}

// --- TLS ---

/**
 * Reads the peer certificate with `node:tls`: a handshake, nothing sent, then the socket is closed.
 * The certificate is verified as usual, so one that has already expired is not read: the handshake
 * fails with `CERT_HAS_EXPIRED`, which is the answer. For a site behind Cloudflare this is the
 * edge certificate, the one a visitor gets.
 *
 * `ca` is for a server whose certificate the system store does not know.
 */
export function nodeTlsProbe(options: Pick<ConnectionOptions, "ca"> = {}): TlsProbe {
  return ({ host, port, timeoutMs }) =>
    new Promise<TlsInfo>((resolve, reject) => {
      // SNI takes a name only.
      const socket = connect({ ...options, host, port, ...(isIP(host) === 0 ? { servername: host } : {}) });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new TlsProbeError(`timeout after ${seconds(timeoutMs)}`));
      }, timeoutMs);
      socket.once("secureConnect", () => {
        clearTimeout(timer);
        const validTo = socket.getPeerX509Certificate()?.validToDate;
        socket.destroy();
        if (validTo === undefined) {
          reject(new TlsProbeError("no peer certificate"));
        } else {
          resolve({ validTo: validTo.toISOString() });
        }
      });
      // `on`, not `once`: an error after the first must not be an unhandled event.
      socket.on("error", (error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(new TlsProbeError(errorCode(error), { cause: error }));
      });
    });
}

interface TlsEndpoint {
  readonly host: string;
  readonly port: number;
  /** `<host>`, with `:<port>` when the port is not 443. */
  readonly name: string;
}

/** Where an https URL's certificate is served, or undefined for any other URL. */
function tlsEndpoint(url: string): TlsEndpoint | undefined {
  if (!URL.canParse(url)) {
    return undefined;
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    return undefined;
  }
  // An IPv6 hostname comes in brackets, which a socket does not take.
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1");
  return { host, port: parsed.port === "" ? 443 : Number(parsed.port), name: parsed.host };
}

interface TlsReading {
  readonly daysLeft: number | null;
  readonly finding?: Finding;
}

/**
 * The days left on one endpoint's certificate, and a `tls-expiring` Finding when they are under the
 * threshold (warning) or gone (critical). A certificate that could not be read gives neither: if the
 * site is down, the GET says so.
 */
async function readTls(
  endpoint: TlsEndpoint,
  context: SiteCheckContext,
  tlsProbe: TlsProbe,
  timeoutMs: number,
): Promise<TlsReading> {
  const subject = `tls/${endpoint.name}`;
  let validTo: number;
  try {
    validTo = Date.parse((await tlsProbe({ host: endpoint.host, port: endpoint.port, timeoutMs })).validTo);
  } catch (error) {
    const reason = error instanceof TlsProbeError ? error.reason : errorCode(error);
    if (reason !== "CERT_HAS_EXPIRED") {
      return { daysLeft: null };
    }
    const detail = "the certificate has expired (the TLS handshake fails with CERT_HAS_EXPIRED)";
    return { daysLeft: null, finding: finding(context, "tls-expiring", "critical", subject, detail) };
  }
  if (Number.isNaN(validTo)) {
    return { daysLeft: null };
  }
  const days = (validTo - context.now.getTime()) / DAY_MS;
  const daysLeft = Math.floor(days);
  if (days >= context.thresholds.certExpiryDays) {
    return { daysLeft };
  }
  const when = new Date(validTo).toISOString();
  const detail =
    days <= 0
      ? `the certificate expired ${plural(Math.floor(-days), "day")} ago (${when})`
      : `the certificate expires in ${plural(daysLeft, "day")} (${when})`;
  return { daysLeft, finding: finding(context, "tls-expiring", days <= 0 ? "critical" : "warning", subject, detail) };
}

// --- slow ---

/** The 95th percentile by nearest rank: the smallest value with at least 95% of the values at or below it. */
export function p95(values: readonly number[]): number | undefined {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil((sorted.length * 95) / 100) - 1];
}

function timeOf(measurement: SiteMeasurement): number {
  const time = Date.parse(measurement.timestamp);
  return Number.isNaN(time) ? 0 : time;
}

/**
 * A `slow` Finding when the p95 of the URL's latest good probes is over the threshold. The samples
 * are this probe and the URL's earlier `ok` measurements from `context.history`, the newest
 * `SLOW_WINDOW_SAMPLES` of them. Failed probes are left out: a fast error page is not a fast site.
 */
function slowFinding(url: string, latencyMs: number, context: SiteCheckContext): Finding | undefined {
  const earlier = (context.history ?? [])
    .filter((measurement) => measurement.url === url && measurement.ok)
    .toSorted((a, b) => timeOf(a) - timeOf(b))
    .flatMap((measurement) => (measurement.latencyMs === null ? [] : [measurement.latencyMs]));
  const samples = [...earlier, latencyMs].slice(-SLOW_WINDOW_SAMPLES);
  const percentile = p95(samples);
  const limit = context.thresholds.siteSlowP95Ms;
  if (samples.length < SLOW_MIN_SAMPLES || percentile === undefined || percentile <= limit) {
    return undefined;
  }
  const detail =
    `p95 latency ${String(percentile)} ms over the last ${plural(samples.length, "probe")} ` +
    `(threshold ${String(limit)} ms); this probe took ${String(latencyMs)} ms`;
  return finding(context, "slow", "warning", siteSubject(url), detail);
}

// --- all sites ---

/** The findings one URL's GET leads to: at most one of down, tunnel, backend and error, or else `slow`. */
function siteFindings(url: string, { last, retried }: Probe, context: SiteCheckContext): Finding[] {
  const again = retried ? "; retried once" : "";
  if (!last.answered) {
    return [finding(context, "site-down", "critical", siteSubject(url), `no answer: ${last.reason}${again}`)];
  }
  if (last.problem !== undefined) {
    return [finding(context, last.problem.kind, "critical", siteSubject(url), `${last.problem.detail}${again}`)];
  }
  const slow = slowFinding(url, last.latencyMs, context);
  return slow === undefined ? [] : [slow];
}

/**
 * Probes every URL at once and never rejects: a site that does not answer is a Finding.
 *
 * - `site-down` (critical): no answer within the timeout, twice.
 * - `tunnel-down`, `no-backend`, `site-error` (critical): see `classifyResponse`.
 * - `slow` (warning): p95 latency over `siteSlowP95Ms`. It needs `context.history`.
 * - `tls-expiring` (warning, critical once expired): under `certExpiryDays` left. One per host, filed under `tls/<host>`.
 */
export async function probeSites(
  urls: readonly string[],
  context: SiteCheckContext,
  options: SiteProbeOptions = {},
): Promise<SiteProbeResult> {
  const probing: Probing = {
    fetch: options.fetch ?? ((url, init) => fetch(url, init)),
    tlsProbe: options.tlsProbe ?? nodeTlsProbe(),
    clock: options.clock ?? (() => performance.now()),
    retryDelayMs: options.retryDelayMs ?? RETRY_DELAY_MS,
    timeoutMs: context.thresholds.siteTimeoutSeconds * 1000,
  };

  // Two URLs on one host share a certificate: it is read once.
  const certificates = new Map<string, Promise<TlsReading>>();
  const tlsFor = (url: string): Promise<TlsReading> => {
    const endpoint = tlsEndpoint(url);
    if (endpoint === undefined) {
      return Promise.resolve({ daysLeft: null });
    }
    const reading =
      certificates.get(endpoint.name) ?? readTls(endpoint, context, probing.tlsProbe, probing.timeoutMs);
    certificates.set(endpoint.name, reading);
    return reading;
  };

  const sites = await Promise.all(
    urls.map(async (url) => {
      const [result, tls] = await Promise.all([probe(url, probing), tlsFor(url)]);
      const { last } = result;
      const measurement: SiteMeasurement = {
        url,
        timestamp: context.now.toISOString(),
        status: last.answered ? last.status : null,
        latencyMs: last.answered ? last.latencyMs : null,
        tlsDaysLeft: tls.daysLeft,
        ok: isHealthy(last),
      };
      return { measurement, findings: siteFindings(url, result, context) };
    }),
  );
  const tlsFindings = (await Promise.all(certificates.values())).flatMap(({ finding: found }) => found ?? []);

  return {
    findings: [...sites.flatMap((site) => site.findings), ...tlsFindings],
    measurements: sites.map((site) => site.measurement),
  };
}
