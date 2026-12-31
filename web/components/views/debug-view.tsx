"use client";

import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";
import { useT } from "@/lib/i18n";
import type { AgentDiagnostics } from "@/lib/types";
import { useDashboard } from "@/lib/use-dashboard";

const PROBE_LABELS = {
  attached: "Attached",
  partial: "Partial coverage",
  error: "Failed",
  waiting: "Waiting",
  disabled: "Disabled",
  fallback: "Fallback",
} as const;

export function DebugView() {
  const { tenant, refreshTick } = useDashboard();
  const t = useT();
  const [data, setData] = useState<{ tenant: string; agents: AgentDiagnostics[] } | null>(null);
  const [failure, setFailure] = useState<{ tenant: string; message: string } | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const payload = await api.agentDiagnostics(abort.signal);
        if (abort.signal.aborted) return;
        setData({ tenant, agents: payload.agents });
        setFailure(null);
      } catch (error) {
        if (!abort.signal.aborted) setFailure({ tenant, message: String(error) });
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(() => void load(), 20_000);
      }
    };
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [tenant, refreshTick]);

  const agents = data?.tenant === tenant ? data.agents : null;
  const error = failure?.tenant === tenant ? failure.message : null;

  return (
    <div className="space-y-3 px-1" data-testid="agent-debug">
      <p className="px-2 text-sm text-muted-foreground">
        {t("Latest reports from agents in this tenant. Status is stale after 90 seconds without a report.")}
      </p>
      {error && (
        <p role="alert" className="glass-sheet border p-3 text-sm text-destructive">
          {t("Could not read agent diagnostics")} · {error}
        </p>
      )}
      {!error && agents === null && <p role="status" className="px-2 text-sm">{t("Loading agent diagnostics…")}</p>}
      {agents?.length === 0 && !error && (
        <p className="glass-surface glass-sheet border p-4 text-sm">
          {t("No agents have reported diagnostics yet. Older agents do not send these reports.")}
        </p>
      )}
      {agents?.map((agent, index) => {
        const problems = agent.probes.filter((probe) => ["error", "partial", "fallback"].includes(probe.state)).length;
        const agentState = agent.stale ? t("Stale") : agent.state === "running" ? t("Running") : t("Failed");
        return (
          <details key={agent.id} open={index === 0} className="glass-surface glass-sheet border">
            <summary className="group flex cursor-pointer list-none flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
              <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" />
              <span className="min-w-0 shrink [overflow-wrap:anywhere]">
                <span className="block font-semibold">{agent.node || agent.id}</span>
                <span className="block text-xs text-muted-foreground">{agent.id} · {agent.version}</span>
              </span>
              <Badge variant={agent.state === "failed" && !agent.stale ? "destructive" : "outline"}>{agentState}</Badge>
              <span className="text-xs tabular-nums text-muted-foreground">
                {agent.probes.reduce((total, probe) => total + probe.attached, 0)} {t("attached links")} · {problems} {t("probe issues")}
              </span>
              <time className="ml-auto text-xs tabular-nums text-muted-foreground">
                {t("Last report")} · {new Date(agent.last_seen_ns / 1e6).toLocaleString()}
              </time>
            </summary>
            <div className="space-y-2 border-t px-3 py-3">
              <p className="px-1 text-xs text-muted-foreground">
                {t("Dropped uploads")} · {agent.dropped_reports} {t("profiles")} · {agent.dropped_maps} {t("map windows")}
              </p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("Probe")}</TableHead>
                    <TableHead>{t("Type")}</TableHead>
                    <TableHead>{t("Status")}</TableHead>
                    <TableHead className="text-right">{t("Links")}</TableHead>
                    <TableHead>{t("Details")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {agent.probes.map((probe) => (
                    <TableRow key={`${probe.kind}:${probe.name}`}>
                      <TableCell className="font-mono text-xs">{probe.name}</TableCell>
                      <TableCell className="font-mono text-xs">{probe.kind}</TableCell>
                      <TableCell>
                        <Badge variant={probe.state === "error" ? "destructive" : "outline"}>{t(PROBE_LABELS[probe.state])}</Badge>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{probe.attached}</TableCell>
                      <TableCell className="min-w-44 max-w-lg whitespace-normal [overflow-wrap:anywhere]">
                        {probe.detail && <div className="text-xs text-muted-foreground">{probe.detail}</div>}
                        {probe.error && <div className="text-xs text-destructive">{probe.error}</div>}
                        {!probe.detail && !probe.error && "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </details>
        );
      })}
    </div>
  );
}
