import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExplanationContext } from '../types.js';

const create = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({
  default: class {
    responses = { create };
  },
}));

const { createOpenAIExplanationModel } = await import('../openai.js');

const context: ExplanationContext = {
  verdict: 'AFFECTED',
  providerChange: { title: 't', sourceUrl: 'https://example.com' },
  applicability: 'UNREADABLE',
  installedStripeSdk: 'UNREADABLE',
  findings: [],
  findingsCount: 0,
  migrationRequirement: 'm',
  remediation: { supported: true, latestAttemptStatus: 'CHECK_RESULTS_UNREADABLE' },
  verification: { status: 'UNREADABLE', steps: [] },
  pullRequest: { exists: false, status: null },
};

/** What is actually sent to the provider, instructions included. */
describe('the instructions sent with facts that cannot be read', () => {
  const model = createOpenAIExplanationModel({ apiKey: 'test', model: 'test' });
  beforeEach(() => create.mockReset());

  it.each([
    [
      'an explanation',
      { summary: 's', whyItMatters: 'w', nextStep: 'n' },
      () => model.generate(context),
    ],
    [
      'a follow-up',
      { answer: 'a' },
      () =>
        model.answerFollowUp({ context, explanation: null, history: [], question: 'Did it pass?' }),
    ],
  ])('say what the markers mean for %s', async (_name, output, ask) => {
    create.mockResolvedValue({ output_text: JSON.stringify(output) });
    await ask();
    const sent = create.mock.calls[0]![0] as { instructions: string; input: unknown };
    expect(JSON.stringify(sent.input)).toContain('UNREADABLE');
    expect(sent.instructions).toMatch(/UNREADABLE.*cannot be read/);
    expect(sent.instructions).toMatch(/never say or suggest that it passed/i);
    expect(sent.instructions).toContain('CHECK_RESULTS_UNREADABLE');
  });
});
