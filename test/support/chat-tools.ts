// The 13 tools a chat run starts with (design 7.4: groups `read` and `metrics` plus `request_tools`),
// written by hand as the model sees them until the real registry (P3-22) exists. One-sentence
// descriptions, parameter descriptions left out when the name is clear, keys in a deliberately
// unsorted order so tests can prove the canonical form.
import type { JsonSchema, ToolDefinition } from '../../src/server/providers/types';

const obj = (properties: Record<string, unknown>, required: string[] = []): JsonSchema => ({
  type: 'object',
  required,
  properties,
  additionalProperties: false,
});

const str = { type: 'string' };
const limit = (max: number): Record<string, unknown> => ({
  maximum: max,
  minimum: 1,
  type: 'integer',
});

/** Unsorted on purpose (metrics before read, `request_tools` first). */
export function chatTools(): ToolDefinition[] {
  return [
    {
      name: 'request_tools',
      description: 'Load more tool groups for the rest of this run.',
      parameters: obj(
        {
          groups: {
            type: 'array',
            items: { type: 'string', enum: ['items', 'sprints', 'retro', 'helpers'] },
          },
        },
        ['groups'],
      ),
    },
    {
      name: 'suggest_sprint_scope',
      description: 'Suggest which items fit the sprint capacity, computed by code.',
      parameters: obj({ targetPoints: { type: 'number' }, sprintId: str }),
    },
    {
      name: 'compute_metric',
      description: 'Compute a chart or metric for the board; numbers come back from code.',
      parameters: obj(
        {
          metric: {
            type: 'string',
            enum: [
              'burndown',
              'burnup',
              'velocity',
              'cycle_time',
              'throughput',
              'cfd',
              'capacity_vs_commitment',
              'forecast',
            ],
          },
          params: { type: 'object', additionalProperties: true },
        },
        ['metric'],
      ),
    },
    {
      name: 'find_similar_stories',
      description: 'Find up to 5 similar finished stories as examples.',
      parameters: obj({ text: str, limit: limit(5) }, ['text']),
    },
    {
      name: 'get_style_guide',
      description: 'Read the active style guide sections.',
      parameters: obj({}),
    },
    {
      name: 'list_proposals',
      description: 'List proposals so you do not duplicate one.',
      parameters: obj({ status: { type: 'string', enum: ['pending', 'accepted', 'rejected'] } }),
    },
    {
      name: 'list_members',
      description: 'List the members, their roles and capacity.',
      parameters: obj({}),
    },
    {
      name: 'get_sprint',
      description: 'Read one sprint with its commitments and capacity.',
      parameters: obj({ id: str }, ['id']),
    },
    {
      name: 'list_sprints',
      description: 'List sprints, newest first.',
      parameters: obj({
        state: { type: 'string', enum: ['planned', 'active', 'completed'] },
        limit: limit(25),
      }),
    },
    {
      name: 'get_item_history',
      description: 'Read the change history of an item.',
      parameters: obj({ key: str, limit: limit(30) }, ['key']),
    },
    {
      name: 'get_item',
      description: 'Read one item with its criteria, links and latest comments.',
      parameters: obj({ key: str }, ['key']),
    },
    {
      name: 'search_items',
      description: 'Search items by text and filters.',
      parameters: obj({
        query: str,
        type: { type: 'string', enum: ['epic', 'story', 'bug', 'spike', 'task'] },
        group: { type: 'string', enum: ['todo', 'in_progress', 'review', 'done', 'parking_lot'] },
        assignee: str,
        sprint: str,
        label: str,
        epic: str,
        limit: limit(25),
      }),
    },
    {
      name: 'board_overview',
      description: 'Sprint status, counts by group, blocked, WIP breaches and stale items.',
      parameters: obj({}),
    },
  ];
}
