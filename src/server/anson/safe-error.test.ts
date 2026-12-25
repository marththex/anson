import { describeError } from './safe-error.js';

describe('describeError', () => {
  it('keeps the class name, a short code, the run id and the tool, and nothing else', () => {
    class Boom extends Error {
      code = '40P01';
      constructor() {
        super('quoted PROMPT-TEXT from the model', { cause: new Error('CAUSE-TEXT') });
        this.name = 'Boom';
      }
    }
    const info = describeError(new Boom(), 'run-1', 'read_note');
    expect(info).toEqual({ name: 'Boom', runId: 'run-1', code: '40P01', tool: 'read_note' });
    expect(JSON.stringify(info)).not.toContain('PROMPT-TEXT');
    expect(JSON.stringify(info)).not.toContain('CAUSE-TEXT');
  });

  it('drops a long or odd code and a name that is not an identifier, and names non-errors', () => {
    const odd = Object.assign(new Error('x'), { code: 'a code with spaces and model text' });
    odd.name = 'has spaces: model text';
    expect(describeError(odd, 'r')).toEqual({ name: 'Error', runId: 'r' });
    expect(describeError('a thrown string with text', 'r')).toEqual({
      name: 'unknown',
      runId: 'r',
    });
    expect(describeError(null, 'r')).toEqual({ name: 'unknown', runId: 'r' });
  });
});
