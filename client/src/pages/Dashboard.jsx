import { useState, useEffect, useCallback } from 'react';
import {
  CalendarCheck,
  Mail,
  Reply,
  Users,
  AlertTriangle,
  MessageSquare,
  BarChart3,
  ChevronRight,
  Zap,
  Clock,
  TrendingUp,
  Activity,
  RefreshCw,
} from 'lucide-react';
import MetricCard from '../components/shared/MetricCard';
import StatusBadge from '../components/shared/StatusBadge';
import AgentAvatar from '../components/shared/AgentAvatar';
import Button from '../components/shared/Button';
import { api } from '../api/client';

// No mock data — all metrics loaded from API

function relTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  const mins = Math.floor((Date.now() - d) / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function mapAttentionItem(item) {
  const ts = item.received_at || item.sent_at;
  if (item.attention_type === 'hot_reply') {
    return {
      ...item,
      type: 'reply',
      message: `${item.first_name} ${item.last_name} at ${item.company} replied — ${item.sentiment}`,
      agent: item.agent_name,
      time: relTime(ts),
    };
  }
  if (item.attention_type === 'send_failure') {
    return {
      ...item,
      type: 'queue',
      message: `Email bounced for ${item.first_name} ${item.last_name} at ${item.company}`,
      agent: item.agent_name,
      time: relTime(ts),
    };
  }
  if (item.attention_type === 'low_queue') {
    return {
      ...item,
      type: 'performance',
      message: `${item.name} queue low — ${item.active_count} of ${item.queue_threshold} threshold`,
      agent: item.name,
      time: 'Now',
    };
  }
  return { ...item, type: 'default', message: item.subject || 'Needs attention', agent: item.agent_name, time: relTime(ts) };
}

function attentionIcon(type) {
  switch (type) {
    case 'reply':
      return <MessageSquare className="h-4 w-4 text-accent" />;
    case 'queue':
      return <AlertTriangle className="h-4 w-4 text-warning" />;
    case 'performance':
      return <BarChart3 className="h-4 w-4 text-danger" />;
    default:
      return <Zap className="h-4 w-4 text-txt-tertiary" />;
  }
}

function SendProgress({ sent, limit }) {
  const pct = Math.round((sent / limit) * 100);
  const barColor = pct >= 100 ? 'bg-success' : pct >= 80 ? 'bg-accent' : 'bg-accent/60';

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="text-txt-secondary">Sends</span>
        <span className="font-mono text-txt-primary">
          {sent}<span className="text-txt-tertiary">/{limit}</span>
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-primary">
        <div
          className={`h-full rounded-full transition-all ${barColor}`}
          style={{ width: `${Math.min(pct, 100)}%` }}
        />
      </div>
    </div>
  );
}

function AgentCard({ agent }) {
  const isManual = agent.role === 'manual';

  return (
    <div className="group rounded-xl border border-border bg-bg-secondary p-5 transition-colors hover:border-accent/30">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-3">
          <AgentAvatar name={agent.name} status={agent.status} size="md" />
          <div>
            <h3 className="font-display text-sm font-semibold text-txt-primary">{agent.name}</h3>
            <p className="text-xs text-txt-tertiary">{agent.title}</p>
          </div>
        </div>
        {isManual ? (
          <span className="inline-flex items-center rounded-full bg-bg-tertiary px-2.5 py-1 text-xs font-medium text-txt-secondary">
            Partner
          </span>
        ) : (
          <StatusBadge status={agent.status} />
        )}
      </div>

      {/* Stats */}
      <div className="mt-5 space-y-3">
        {isManual ? (
          <div className="rounded-lg bg-bg-primary px-3 py-3 text-center">
            <p className="text-xs text-txt-secondary">Manual — Tracking Only</p>
            <p className="mt-1 text-[10px] text-txt-tertiary">Activity synced via inbox monitoring</p>
          </div>
        ) : (
          <SendProgress sent={agent.sentToday} limit={agent.limit} />
        )}

        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-lg bg-bg-primary px-3 py-2 text-center">
            <p className="font-mono text-lg font-bold text-txt-primary">{agent.replyRate}%</p>
            <p className="text-[10px] uppercase tracking-wider text-txt-tertiary">Reply Rate</p>
          </div>
          <div className="rounded-lg bg-bg-primary px-3 py-2 text-center">
            <p className="font-mono text-lg font-bold text-accent">{agent.appointmentsWeek}</p>
            <p className="text-[10px] uppercase tracking-wider text-txt-tertiary">Appts</p>
          </div>
          {isManual ? (
            <div className="rounded-lg bg-bg-primary px-3 py-2 text-center">
              <p className="font-mono text-lg font-bold text-txt-primary">{agent.sentToday || 0}</p>
              <p className="text-[10px] uppercase tracking-wider text-txt-tertiary">Tracked</p>
            </div>
          ) : (
            <div className="rounded-lg bg-bg-primary px-3 py-2 text-center">
              <p className={`font-mono text-lg font-bold ${agent.queueSize < 100 ? 'text-warning' : 'text-txt-primary'}`}>
                {agent.queueSize}
              </p>
              <p className="text-[10px] uppercase tracking-wider text-txt-tertiary">Queue</p>
            </div>
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="mt-4 flex items-center justify-end">
        <button className="flex items-center gap-1 text-xs text-txt-tertiary transition-colors hover:text-accent">
          View Details <ChevronRight className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

const money = (n) => `$${Math.round(n || 0).toLocaleString()}`;
const shortMoney = (n) => (n >= 1000 ? `$${(n / 1000).toFixed(1)}K` : money(n));
const firstName = (s) => (s || '').split(' ')[0];

// The deals behind the Closed Won tile, opened by clicking it.
function WonDealsList({ deals }) {
  return (
    <div className="mt-4 rounded-xl border border-border bg-bg-secondary px-5 py-3">
      {deals.length === 0 ? (
        <p className="py-2 text-sm text-txt-secondary">No closed won deals yet.</p>
      ) : (
        <div className="overflow-x-auto"><table className="w-full min-w-[640px] text-sm">
          <thead>
            <tr className="text-left text-xs text-txt-tertiary">
              <th className="py-2 font-medium">Company</th>
              <th className="py-2 font-medium">Won</th>
              <th className="py-2 text-right font-medium">MRC</th>
              <th className="py-2 text-right font-medium">Term</th>
              <th className="py-2 text-right font-medium">Contract</th>
              <th className="py-2 pl-6 font-medium">Sourced by</th>
            </tr>
          </thead>
          <tbody>
            {deals.map((d) => (
              <tr key={d.id} className="border-t border-border align-top">
                <td className="py-2.5">
                  <p className="font-medium text-txt-primary">
                    {d.company}
                    {d.deals > 1 && (
                      <span className="ml-2 rounded bg-success/10 px-1.5 py-0.5 text-[10px] font-medium text-success">
                        {d.deals} deals
                      </span>
                    )}
                  </p>
                  {d.contact && <p className="text-xs text-txt-secondary">{d.contact}</p>}
                </td>
                <td className="whitespace-nowrap py-2.5 pr-4 text-txt-secondary">
                  {d.wonAt
                    ? new Date(d.wonAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/Chicago' })
                    : <span className="text-txt-tertiary">No date</span>}
                </td>
                <td className="whitespace-nowrap py-2.5 text-right font-mono text-txt-primary">{d.mrc != null ? `${money(d.mrc)}/mo` : '—'}</td>
                <td className="whitespace-nowrap py-2.5 pl-4 text-right text-txt-secondary">{d.termMonths ? `${d.termMonths} mo` : '—'}</td>
                <td className="whitespace-nowrap py-2.5 pl-4 text-right font-mono text-txt-secondary">{d.contract != null ? shortMoney(d.contract) : '—'}</td>
                <td className="py-2.5 pl-6 text-txt-secondary">
                  {d.sdr ? `${firstName(d.sdr)}${d.partner ? ` + ${firstName(d.partner)}` : ''}` : (d.partner ? firstName(d.partner) : '—')}
                </td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
    </div>
  );
}

export default function Dashboard() {
  const [agents, setAgents] = useState([]);
  const [metrics, setMetrics] = useState({
    appointmentsBooked: 0,
    emailsSentToday: 0,
    replyRate: 0,
    prospectsInSequence: 0,
  });
  const [attention, setAttention] = useState([]);
  const [showWon, setShowWon] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const fetchData = useCallback(async () => {
    setRefreshing(true);
    try {
      const [metricsData, agentsData, attentionData] = await Promise.allSettled([
        api.getDashboardMetrics(),
        api.getDashboardAgents(),
        api.getAttentionFeed(),
      ]);
      if (metricsData.status === 'fulfilled') setMetrics(metricsData.value);
      // The API returns snake_case counts; the cards read camelCase.  They never
      // matched, so every card showed blank numbers.
      if (agentsData.status === 'fulfilled') setAgents((agentsData.value || []).map((a) => ({
        ...a,
        sentToday: Number(a.sent_today) || 0,
        limit: Number(a.daily_limit) || 0,
        replyRate: Number(a.sent_7d) > 0 ? Math.round((Number(a.replies_7d) / Number(a.sent_7d)) * 1000) / 10 : 0,
        appointmentsWeek: Number(a.appointments) || 0,
        queueSize: Number(a.queue_size) || 0,
      })));
      if (attentionData.status === 'fulfilled') setAttention((attentionData.value || []).map(mapAttentionItem));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
    const interval = setInterval(fetchData, 60000);
    return () => clearInterval(interval);
  }, [fetchData]);

  const totalAppointments = metrics.appointmentsBooked;
  const totalSentToday = metrics.emailsSentToday;
  const avgReplyRate = metrics.replyRate;
  const totalInSequence = metrics.prospectsInSequence;

  return (
    <div className="min-h-screen bg-bg-primary">
      {/* Page Header */}
      <div className="border-b border-border bg-bg-secondary/50 px-6 py-6 lg:px-10">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="font-display text-2xl font-bold text-txt-primary">Command Center</h1>
            <p className="mt-1 text-sm text-txt-secondary">
              Good morning, Jonathan. Here is your fleet status.
            </p>
          </div>
          <div className="flex items-center gap-4">
            <button
              onClick={fetchData}
              disabled={refreshing}
              className="flex items-center gap-1.5 rounded-lg border border-border bg-bg-tertiary px-3 py-1.5 text-xs text-txt-secondary transition-colors hover:text-txt-primary disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
            <div className="flex items-center gap-2 text-xs text-txt-tertiary">
              <Clock className="h-3.5 w-3.5" />
              <span className="font-mono">
                {new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="px-6 py-8 lg:px-10">
        {/* Hero Metric + Secondary Metrics Row */}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
          <MetricCard
            label="Appointments Booked"
            value={totalAppointments}
            sub="All time, across all agents"
            accent
            className="sm:col-span-2 lg:col-span-1 ring-1 ring-accent/20"
          />
          <button
            type="button"
            onClick={() => setShowWon((v) => !v)}
            aria-expanded={showWon}
            className="text-left rounded-xl transition-colors hover:ring-1 hover:ring-accent/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <MetricCard
              label="Closed Won"
              value={`$${Math.round(metrics.wonMrc || 0).toLocaleString()}/mo`}
              sub={
                <>
                  {`${metrics.dealsWon || 0} ${metrics.dealsWon === 1 ? 'deal' : 'deals'} · $${Math.round(metrics.wonContract || 0).toLocaleString()} contract`}
                  <span className="mt-2 flex items-center gap-1 text-accent">
                    {showWon ? 'Hide deals' : 'Show deals'}
                    <ChevronRight className={`h-3 w-3 transition-transform ${showWon ? '-rotate-90' : 'rotate-90'}`} />
                  </span>
                </>
              }
              className={`h-full ${showWon ? 'border-accent/50' : ''}`}
            />
          </button>
          <MetricCard
            label="Emails Sent Today"
            value={totalSentToday}
            sub={`${agents.filter(a => a.status === 'active').length} agents active`}
          />
          <MetricCard
            label="Reply Rate (7-Day)"
            value={`${avgReplyRate}%`}
            sub="Across all sequences"
          />
          <MetricCard
            label="Prospects In Sequence"
            value={totalInSequence.toLocaleString()}
            sub="Total active queue"
          />
        </div>

        {showWon && <WonDealsList deals={metrics.wonDeals || []} />}

        {/* Agent Roster + Attention Feed */}
        <div className="mt-8 grid gap-6 xl:grid-cols-[1fr_380px]">
          {/* Agent Cards Grid */}
          <div>
            <div className="mb-4 flex items-center justify-between">
              <h2 className="font-display text-lg font-semibold text-txt-primary">
                AI Agents
              </h2>
              <span className="text-xs text-txt-tertiary">
                {agents.filter(a => a.role === 'outbound' && a.status === 'active').length} of {agents.filter(a => a.role === 'outbound').length} active
              </span>
            </div>
            <div className="grid gap-4 sm:grid-cols-1 lg:grid-cols-2">
              {agents.filter(a => a.role !== 'manual' && a.role !== 'closer').map((agent) => (
                <AgentCard key={agent.id} agent={agent} />
              ))}
            </div>

            {agents.some(a => a.role === 'manual') && (
              <>
                <div className="mb-4 mt-8 flex items-center justify-between">
                  <h2 className="font-display text-lg font-semibold text-txt-primary">
                    Partner Agents
                  </h2>
                  <span className="text-xs text-txt-tertiary">
                    {agents.filter(a => a.role === 'manual' && a.status === 'active').length} of {agents.filter(a => a.role === 'manual').length} active
                  </span>
                </div>
                <div className="grid gap-4 sm:grid-cols-1 lg:grid-cols-2">
                  {agents.filter(a => a.role === 'manual').map((agent) => (
                    <AgentCard key={agent.id} agent={agent} />
                  ))}
                </div>
              </>
            )}
          </div>

          {/* Attention Feed */}
          <div>
            <div className="mb-4 flex items-center justify-between">
              <h2 className="font-display text-lg font-semibold text-txt-primary">
                Attention Feed
              </h2>
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-danger text-[10px] font-bold text-white">
                {attention.length}
              </span>
            </div>
            <div className="rounded-xl border border-border bg-bg-secondary">
              <div className="divide-y divide-border">
                {attention.map((item) => (
                  <div
                    key={item.id}
                    className="flex gap-3 px-4 py-3.5 transition-colors hover:bg-bg-tertiary/50 cursor-pointer"
                  >
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-bg-primary">
                      {attentionIcon(item.type)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-txt-primary leading-snug">{item.message}</p>
                      <div className="mt-1 flex items-center gap-2 text-xs text-txt-tertiary">
                        <span>{item.agent}</span>
                        <span className="text-border">|</span>
                        <span>{item.time}</span>
                      </div>
                    </div>
                    <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-txt-tertiary" />
                  </div>
                ))}
              </div>

              <div className="border-t border-border px-4 py-3">
                <Button variant="ghost" className="w-full justify-center text-xs">
                  View All Notifications
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
