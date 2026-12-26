import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  READ_ONLY_ANNOTATIONS,
  IDEMPOTENT_WRITE_ANNOTATIONS,
  assertSiteAllowed,
  confirmSchema,
  formatVrmError,
  idSiteSchema,
  requireConfirm,
  resolveAuth,
  sitePath,
} from './helpers.js';
import { outputSchemas } from './output_schemas.js';

interface VrmAlarmsResponse {
  success: boolean;
  rateLimited?: boolean;
  alarms?: unknown[];
  devices?: unknown[];
  users?: unknown[];
  attributes?: unknown[];
}

interface AttributeLike {
  idDataAttribute?: number;
  code?: string;
  description?: string;
}

// A real site returned 1,082 alarmable data attributes (302 kB of JSON), which
// made the whole result too large for an MCP client to accept. The attribute
// list is a lookup table for vrm_add_alarm, so it is opt-in.
const ATTRIBUTE_LIMIT_DEFAULT = 50;
const ATTRIBUTE_LIMIT_MAX = 500;
const ATTRIBUTE_LINES_MAX = 50;
const ALARM_LINES_MAX = 50;

export function pickAttributes(
  attributes: unknown[],
  opts: { attributeSearch?: string; attributeLimit?: number; includeAllAttributes?: boolean },
): { mode: 'omitted' | 'search' | 'all'; list: unknown[]; matched: number; truncated: boolean } {
  if (opts.includeAllAttributes) {
    return { mode: 'all', list: attributes, matched: attributes.length, truncated: false };
  }
  if (!opts.attributeSearch) {
    return { mode: 'omitted', list: [], matched: 0, truncated: false };
  }
  const needle = opts.attributeSearch.toLowerCase();
  const matches = attributes.filter((attr) => {
    const a = (attr ?? {}) as AttributeLike;
    return (
      String(a.code ?? '').toLowerCase().includes(needle) ||
      String(a.description ?? '').toLowerCase().includes(needle)
    );
  });
  const limit = opts.attributeLimit ?? ATTRIBUTE_LIMIT_DEFAULT;
  return { mode: 'search', list: matches.slice(0, limit), matched: matches.length, truncated: matches.length > limit };
}

function describeAlarm(alarm: unknown, attributes: unknown[]): string {
  const a = (alarm ?? {}) as Record<string, unknown>;
  const id = a['idDataAttribute'];
  const attr = attributes.find((x) => (x as AttributeLike | null)?.idDataAttribute === id) as AttributeLike | undefined;
  const name = attr ? `${attr.description ?? ''} (\`${attr.code ?? ''}\`)`.trim() : `attribute ${String(id ?? '?')}`;
  const parts = [`${name}, instance ${String(a['instance'] ?? '?')}`];
  const enabled = a['AlarmEnabled'] ?? a['alarmEnabled'];
  if (enabled !== undefined) parts.push(`enabled ${String(enabled)}`);
  for (const key of ['lowAlarm', 'highAlarm']) {
    if (a[key] !== undefined && a[key] !== null) parts.push(`${key} ${String(a[key])}`);
  }
  return parts.join(', ');
}

export function registerAlarmsTools(server: McpServer): void {
  server.registerTool(
    'vrm_get_alarms',
    {
      title: 'Get VRM alarms for a site',
      description:
        'Get the alarms configured for a VRM installation, the devices, and the users who receive notifications. The data attributes that alarms can be defined on (over 1,000 entries, ~300 kB) are left out unless asked for: pass attributeSearch to find some by code or description (e.g. "grid", "soc"), or includeAllAttributes for the full list. Read-only. Endpoint: GET /installations/{idSite}/alarms.',
      inputSchema: {
        idSite: idSiteSchema,
        attributeSearch: z
          .string()
          .min(1)
          .optional()
          .describe('Return only data attributes whose code or description contains this text (case-insensitive), at most attributeLimit of them. Use it to find the idDataAttribute for vrm_add_alarm.'),
        attributeLimit: z
          .number()
          .int()
          .min(1)
          .max(ATTRIBUTE_LIMIT_MAX)
          .optional()
          .describe(`Max data attributes returned for attributeSearch (default ${ATTRIBUTE_LIMIT_DEFAULT}).`),
        includeAllAttributes: z
          .boolean()
          .optional()
          .describe('Return every data attribute (~300 kB for a typical site). Default false.'),
      },
      outputSchema: outputSchemas.alarms,
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ idSite, attributeSearch, attributeLimit, includeAllAttributes }, extra) => {
      const auth = resolveAuth(extra);
      if (!auth.ok) {
        return auth.error;
      }

      try {
        assertSiteAllowed(idSite);
        const data = await auth.client.get<VrmAlarmsResponse>(sitePath(idSite, 'alarms'));

        const alarms = data.alarms ?? [];
        const devices = data.devices ?? [];
        const users = data.users ?? [];
        const attributes = data.attributes ?? [];
        const picked = pickAttributes(attributes, { attributeSearch, attributeLimit, includeAllAttributes });

        const lines: string[] = [
          `# Alarms for site ${idSite}`,
          '',
          `- **Configured alarms**: ${alarms.length}`,
          `- **Devices**: ${devices.length}`,
          `- **Notification users**: ${users.length}`,
          `- **Available data attributes**: ${attributes.length}`,
          '',
        ];

        if (data.rateLimited) {
          lines.push('> ⚠️ VRM reported the response was rate-limited; some data may be missing.');
          lines.push('');
        }

        for (const alarm of alarms.slice(0, ALARM_LINES_MAX)) {
          lines.push(`- ${describeAlarm(alarm, attributes)}`);
        }
        if (alarms.length > ALARM_LINES_MAX) {
          lines.push(`- … ${alarms.length - ALARM_LINES_MAX} more in structuredContent.alarms`);
        }
        if (alarms.length > 0) lines.push('');

        if (picked.mode === 'omitted') {
          lines.push('Data attributes are left out. Pass attributeSearch (e.g. "soc") to find some, or includeAllAttributes for all of them.');
        } else {
          const label = picked.mode === 'all' ? 'All data attributes' : `Data attributes matching "${attributeSearch}"`;
          lines.push(`## ${label}: ${picked.matched}${picked.truncated ? ` (showing ${picked.list.length})` : ''}`);
          for (const attr of picked.list.slice(0, ATTRIBUTE_LINES_MAX)) {
            const a = attr as AttributeLike;
            lines.push(`- ${a.idDataAttribute ?? '?'} \`${a.code ?? ''}\` ${a.description ?? ''}`.trimEnd());
          }
          if (picked.list.length > ATTRIBUTE_LINES_MAX) {
            lines.push(`- … ${picked.list.length - ATTRIBUTE_LINES_MAX} more in structuredContent.attributes`);
          }
        }

        const structured: Record<string, unknown> = {
          ...(data as unknown as Record<string, unknown>),
          attributeCount: attributes.length,
        };
        if (picked.mode === 'omitted') {
          delete structured['attributes'];
        } else {
          structured['attributes'] = picked.list;
          structured['attributesMatched'] = picked.matched;
          structured['attributesTruncated'] = picked.truncated;
        }

        return {
          content: [{ type: 'text', text: lines.join('\n') }],
          structuredContent: structured,
        };
      } catch (error) {
        return formatVrmError(error);
      }
    },
  );

  server.registerTool(
    'vrm_clear_alarm',
    {
      title: 'Clear an alarm on an installation',
      description:
        'Acknowledge and clear an active alarm on a VRM installation. DESTRUCTIVE: modifies the Event Log. Endpoint: POST /installations/{idSite}/clear-alarm.',
      inputSchema: {
        idSite: idSiteSchema,
        alarmId: z.number().int().positive().describe('The alarm ID (idDataAttribute) to clear.'),
        confirm: confirmSchema,
      },
      outputSchema: outputSchemas.successWithIdSite,
      annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    },
    async ({ idSite, alarmId, confirm }, extra) => {
      const gate = requireConfirm(confirm, 'vrm_clear_alarm', extra);
      if (gate) {
        return gate;
      }
      const auth = resolveAuth(extra);
      if (!auth.ok) {
        return auth.error;
      }
      try {
        assertSiteAllowed(idSite);
        const data = await auth.client.post<{ success: boolean; idSite?: string }>(
          sitePath(idSite, 'clear-alarm'),
          { alarmId },
        );
        return {
          content: [{ type: 'text', text: `Cleared alarm ${alarmId} on site ${idSite}. success=${data.success}.` }],
          structuredContent: data as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return formatVrmError(error);
      }
    },
  );

  server.registerTool(
    'vrm_add_alarm',
    {
      title: 'Add an alarm configuration',
      description:
        'Create a new alarm on an installation. Two variants: float (numeric threshold, PascalCase field names) and enum (set membership, camelCase names). DESTRUCTIVE. Endpoint: POST /installations/{idSite}/alarms.',
      inputSchema: {
        idSite: idSiteSchema,
        alarm: z
          .record(z.string(), z.unknown())
          .describe('Alarm body. Float example: { idDataAttribute, instance, AlarmEnabled, NotifyAfterSeconds, highAlarm, highAlarmHysteresis, lowAlarm, lowAlarmHysteresis }. Enum example: { idDataAttribute, instance, alarmEnabled, notifyAfterSeconds, enumValues: [...] }.'),
        confirm: confirmSchema,
      },
      outputSchema: outputSchemas.success,
      annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    },
    async ({ idSite, alarm, confirm }, extra) => {
      const gate = requireConfirm(confirm, 'vrm_add_alarm', extra);
      if (gate) {
        return gate;
      }
      const auth = resolveAuth(extra);
      if (!auth.ok) {
        return auth.error;
      }
      try {
        assertSiteAllowed(idSite);
        const data = await auth.client.post<{ success: boolean }>(sitePath(idSite, 'alarms'), alarm);
        return {
          content: [{ type: 'text', text: `# Alarm added on site ${idSite}\n\nsuccess: ${data.success}` }],
          structuredContent: data as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return formatVrmError(error);
      }
    },
  );

  server.registerTool(
    'vrm_edit_alarm',
    {
      title: 'Edit an alarm configuration',
      description:
        'Update an existing alarm on an installation. Same body shape as vrm_add_alarm (float or enum variant). DESTRUCTIVE. Endpoint: PUT /installations/{idSite}/alarms.',
      inputSchema: {
        idSite: idSiteSchema,
        alarm: z
          .record(z.string(), z.unknown())
          .describe('Alarm body. See vrm_add_alarm for the shape (float vs enum variants).'),
        confirm: confirmSchema,
      },
      outputSchema: outputSchemas.success,
      annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    },
    async ({ idSite, alarm, confirm }, extra) => {
      const gate = requireConfirm(confirm, 'vrm_edit_alarm', extra);
      if (gate) {
        return gate;
      }
      const auth = resolveAuth(extra);
      if (!auth.ok) {
        return auth.error;
      }
      try {
        assertSiteAllowed(idSite);
        const data = await auth.client.put<{ success: boolean }>(sitePath(idSite, 'alarms'), alarm);
        return {
          content: [{ type: 'text', text: `# Alarm edited on site ${idSite}\n\nsuccess: ${data.success}` }],
          structuredContent: data as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return formatVrmError(error);
      }
    },
  );

  server.registerTool(
    'vrm_delete_alarm',
    {
      title: 'Delete an alarm configuration',
      description:
        'Remove an alarm definition from an installation (not just acknowledge — actually deletes it). DESTRUCTIVE. Endpoint: DELETE /installations/{idSite}/alarms.',
      inputSchema: {
        idSite: idSiteSchema,
        idDataAttribute: z.number().int().positive().describe('Data attribute ID bound to the alarm.'),
        instance: z.number().int().min(0).max(255).describe('Device instance.'),
        confirm: confirmSchema,
      },
      outputSchema: outputSchemas.successWithIdSite,
      annotations: IDEMPOTENT_WRITE_ANNOTATIONS,
    },
    async ({ idSite, idDataAttribute, instance, confirm }, extra) => {
      const gate = requireConfirm(confirm, 'vrm_delete_alarm', extra);
      if (gate) {
        return gate;
      }
      const auth = resolveAuth(extra);
      if (!auth.ok) {
        return auth.error;
      }
      try {
        assertSiteAllowed(idSite);
        const data = await auth.client.delete<{ success: boolean; idSite?: number }>(
          sitePath(idSite, 'alarms'),
          { idDataAttribute, instance },
        );
        return {
          content: [{ type: 'text', text: `Deleted alarm (idDataAttribute=${idDataAttribute}, instance=${instance}) on site ${idSite}. success=${data.success}.` }],
          structuredContent: data as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return formatVrmError(error);
      }
    },
  );
}
