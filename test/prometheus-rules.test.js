'use strict';
// The alert rules shipped in deploy/prometheus/openvibe-rules.yml (loaded by Prometheus' rule_files; `ovhost alerts
// relay` sends what fires). Promtool is not installed on every agent box, so this checks the contract the AI gauge
// and the rule share: the alert names the gauge and carries a severity.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const rules = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'prometheus', 'openvibe-rules.yml'), 'utf8');
assert.ok(/alert: OpenVibeAiAbuseThrottling\n/.test(rules), 'the abuse alert exists');
assert.ok(/alert: OpenVibePageCounterSilent\n\s+expr: report_page_counter_silent == 1\n\s+for: 1m\n\s+labels: \{ severity: page \}/.test(rules), 'a silent page counter pages the operator after Report detects the gap');
assert.ok(/expr: sum\(ai_abuse_throttles\) > 20/.test(rules), 'it reads the AI gauge');
assert.ok(/alert: OpenVibeAiAbuseThrottling[\s\S]{0,200}severity: ticket/.test(rules), 'it opens a review item, never a page');
assert.ok(/alert: OpenVibeAiProviderBalanceLow\n/.test(rules) && /alert: OpenVibeAiGpuInstanceNotDestroyed\n/.test(rules), 'the earlier AI alerts are untouched');
assert.ok(/alert: OpenVibeDataTermsChanged\n\s+expr: sources_terms_attention > 0\n[\s\S]{0,80}severity: ticket/.test(rules), 'changed terms of a data source ring the bell, never a page');
assert.ok(/alert: OpenVibeErrorLoop\n\s+expr: max by \(service\) \(openvibe_error_loops > 0 and on \(service\) \(time\(\) - openvibe_error_groups_last_run_timestamp_seconds\) < 10800\)\n[\s\S]{0,60}severity: ticket/.test(rules), 'a stuck error loop opens one ticket per service, never a page, and only from a fresh measurement');
assert.ok(/alert: OpenVibeErrorGroupsUnread\n\s+expr: max by \(service\) \(openvibe_error_groups_read_ok == 0 and on \(service\) \(time\(\) - openvibe_error_groups_last_run_timestamp_seconds\) < 10800\)\n[\s\S]{0,60}severity: ticket/.test(rules), 'a failed or partial journal read is its own ticket, never a silent zero');

// A service that stays degraded (docs/ready-health.md): one ticket per service after an hour, never a page, and only
// while the readiness probe's last run is fresh, so a stopped probe's old file is not read as a degraded service.
const degraded = rules.slice(rules.indexOf('- alert: OpenVibeServiceDegraded\n'));
assert.ok(rules.includes('- alert: OpenVibeServiceDegraded\n'), 'the degraded alert exists');
const degradedRule = degraded.slice(0, degraded.indexOf('\n      - alert:', 1));
assert.ok(degradedRule.includes('expr: max by (service) (openvibe_service_degraded) > 0 and on () (time() - openvibe_service_ready_last_run_timestamp < 20 * 60)\n'), 'one series per service, only with a fresh probe run');
assert.ok(/\n\s+for: 1h\n/.test(degradedRule), 'it must stay degraded for an hour');
assert.ok(/labels: \{ severity: ticket \}/.test(degradedRule) && !/severity: page/.test(degradedRule), 'it opens a ticket, never a page');
assert.ok(/summary: '\{\{ \$labels\.service \}\}[^\n]*\$c\.Labels\.check[^\n]*sudo ovhost status \{\{ \$labels\.service \}\}'\n/.test(degradedRule), 'it names the service, its checks and the command');
assert.ok(!/\$labels\.(instance|job)/.test(degradedRule), 'it speaks of the service, never the host');
assert.ok(/alert: OpenVibeServiceNotReady\n\s+expr: openvibe_service_ready == 0\n\s+for: 15m\n\s+labels: \{ severity: page \}/.test(rules), 'not ready still pages');
const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'ready-health.md'), 'utf8');
assert.ok(/`OpenVibeServiceDegraded` fires when a service has had an `openvibe_service_degraded` line for an hour,\n\s+severity `ticket`/.test(doc), 'the readiness doc describes it');
assert.ok(/alert: OpenVibeFirewallRestoreFailed\n\s+expr: openvibe_firewall_restore_failed > 0\n[\s\S]{0,40}severity: page/.test(rules), 'a firewall that could not be restored pages');
console.log('prometheus rules: all checks passed');
