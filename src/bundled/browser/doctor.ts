// Firefox shim: stands in for the upstream module of the same name so the vendored files stay unmodified.
import type { BrowserStatus, BrowserTransport } from "./client.types.js";

export type BrowserDoctorCheck = {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail" | "info";
  summary: string;
  fixHint?: string;
};

export type BrowserDoctorReport = {
  ok: boolean;
  profile: string;
  transport: BrowserTransport;
  checks: BrowserDoctorCheck[];
  status: BrowserStatus;
};