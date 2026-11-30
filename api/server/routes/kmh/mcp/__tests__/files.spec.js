const { LibreError } = require('../libre');
const { ToolError } = require('../agents');
const { listAgentFiles, addAgentFile, removeAgentFile } = require('../files');

const AGENT = { id: 'agent_abc', _id: 'mongo1', name: 'Helper' };
const FILES = [
  { file_id: 'f1', filename: 'a.txt', bytes: 5, filepath: '/uploads/u/a.txt', text: 'x' },
  { file_id: 'f2', filename: 'b.pdf', bytes: 9, filepath: '/uploads/u/b.pdf' },
];

/**
 * expanded: the /expanded read (an Error is thrown); defaults to every
 * listed file being a knowledge (file_search) file.
 */
function fakeClient(files = FILES, { expanded, deleted = { message: 'ok' } } = {}) {
  const calls = [];
  const full = expanded ?? {
    ...AGENT,
    tool_resources: { file_search: { file_ids: files.map((f) => f.file_id) } },
  };
  return {
    // KMH: no agent uses a blocked MCP server here (blocked.spec.js covers that).
    blockedAgentIds: jest.fn(async () => new Set()),
    blockedSkillIds: jest.fn(async () => new Set()),
    calls,
    json: jest.fn(async (method, path, opts) => {
      calls.push({ method, path, opts });
      if (method === 'GET' && path === '/api/agents/agent_abc') {
        return AGENT;
      }
      if (method === 'GET' && path === '/api/agents/agent_abc/expanded') {
        if (full instanceof Error) {
          throw full;
        }
        return full;
      }
      if (method === 'GET' && path === '/api/files/agent/agent_abc') {
        return files;
      }
      if (method === 'DELETE' && path === '/api/files') {
        return deleted;
      }
      throw new LibreError(`no route ${method} ${path}`, { status: 404 });
    }),
    form: jest.fn(async (path, fd) => {
      calls.push({ method: 'FORM', path, fd });
      return { message: 'File uploaded', file_id: fd.get('file_id'), filename: 'hello.txt' };
    }),
  };
}

const codeOf = async (p) =>
  p.then(
    () => null,
    (e) => e,
  );

describe('listAgentFiles', () => {
  it('returns id, name and size only', async () => {
    const out = await listAgentFiles(fakeClient(), 'agent_abc');
    expect(out).toEqual({
      agent: { id: 'agent_abc', name: 'Helper' },
      files: [
        { file_id: 'f1', filename: 'a.txt', bytes: 5 },
        { file_id: 'f2', filename: 'b.pdf', bytes: 9 },
      ],
    });
  });
});

describe('listAgentFiles: knowledge only', () => {
  it('leaves out files attached for other tools', async () => {
    const client = fakeClient(FILES, {
      expanded: {
        ...AGENT,
        tool_resources: { file_search: { file_ids: ['f1'] }, execute_code: { file_ids: ['f2'] } },
      },
    });
    const out = await listAgentFiles(client, 'agent_abc');
    expect(out.files).toEqual([{ file_id: 'f1', filename: 'a.txt', bytes: 5 }]);
  });
});

describe('addAgentFile', () => {
  it('sends the UI form fields for text', async () => {
    const client = fakeClient();
    const out = await addAgentFile(client, 'agent_abc', {
      filename: 'hello world.txt',
      text: 'hello',
    });
    const fd = client.form.mock.calls[0][1];
    expect(client.form.mock.calls[0][0]).toBe('/api/files');
    expect(fd.get('endpoint')).toBe('agents');
    expect(fd.get('agent_id')).toBe('agent_abc');
    expect(fd.get('tool_resource')).toBe('file_search');
    expect(fd.get('file_id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const file = fd.get('file');
    expect(file.name).toBe('hello%20world.txt');
    expect(file.type).toBe('text/plain');
    expect(await file.text()).toBe('hello');
    expect(out).toEqual({
      agent: { id: 'agent_abc', name: 'Helper' },
      file_id: fd.get('file_id'),
      filename: 'hello.txt',
    });
  });

  it('accepts valid base64', async () => {
    const client = fakeClient();
    await addAgentFile(client, 'agent_abc', {
      filename: 'x.pdf',
      base64: Buffer.from('hi!').toString('base64'),
    });
    const file = client.form.mock.calls[0][1].get('file');
    expect(await file.text()).toBe('hi!');
    expect(file.type).toBe('application/pdf');
  });

  it.each([
    ['notes.md', 'text/markdown'],
    ['data.csv', 'text/csv'],
    ['data.json', 'application/json'],
    ['page.html', 'text/html'],
    ['brief.pdf', 'application/pdf'],
    ['Brief.DOCX', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ])('sends %s as %s', async (filename, type) => {
    const client = fakeClient();
    await addAgentFile(client, 'agent_abc', { filename, base64: 'aGk=' });
    expect(client.form.mock.calls[0][1].get('file').type).toBe(type);
  });

  it.each(['README', 'notes.zzz', 'blob.bin'])(
    'sends text with an unknown extension (%s) as text/plain',
    async (filename) => {
      const client = fakeClient();
      await addAgentFile(client, 'agent_abc', { filename, text: 'hi' });
      expect(client.form.mock.calls[0][1].get('file').type).toBe('text/plain');
    },
  );

  it.each(['README', 'notes.zzz', 'blob.bin'])(
    'refuses base64 with an unknown extension (%s) without uploading',
    async (filename) => {
      const client = fakeClient();
      const err = await codeOf(addAgentFile(client, 'agent_abc', { filename, base64: 'aGk=' }));
      expect(err).toBeInstanceOf(ToolError);
      expect(err.code).toBe('unsupported_file_type');
      expect(err.message).toMatch(/txt, md, csv, json, html, pdf, docx, xlsx, pptx/);
      expect(client.form).not.toHaveBeenCalled();
    },
  );

  it('rejects base64 decoding past 10 MB without uploading', async () => {
    const client = fakeClient();
    const big = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64');
    const err = await codeOf(addAgentFile(client, 'agent_abc', { filename: 'x', base64: big }));
    expect(err).toBeInstanceOf(ToolError);
    expect(err.code).toBe('file_too_large');
    expect(client.form).not.toHaveBeenCalled();
  });

  it('accepts exactly 10 MB', async () => {
    const client = fakeClient();
    const ok = Buffer.alloc(10 * 1024 * 1024).toString('base64');
    await addAgentFile(client, 'agent_abc', { filename: 'x.pdf', base64: ok });
    expect(client.form).toHaveBeenCalledTimes(1);
  });

  it('counts UTF-8 bytes of text toward the cap', async () => {
    const client = fakeClient();
    const text = '€'.repeat(Math.ceil((10 * 1024 * 1024 + 1) / 3));
    const err = await codeOf(addAgentFile(client, 'agent_abc', { filename: 'x', text }));
    expect(err.code).toBe('file_too_large');
    expect(client.form).not.toHaveBeenCalled();
  });

  it.each(['not base64!!', 'abc', 'YW=Jj', 'YQ==YQ==', ''])(
    'rejects bad base64 %j',
    async (b64) => {
      const client = fakeClient();
      const err = await codeOf(addAgentFile(client, 'agent_abc', { filename: 'x', base64: b64 }));
      expect(err).toBeInstanceOf(ToolError);
      expect(err.code).toBe('bad_base64');
      expect(client.form).not.toHaveBeenCalled();
    },
  );

  it.each([[{ filename: 'x', text: 'a', base64: 'YQ==' }], [{ filename: 'x' }]])(
    'requires exactly one of text/base64 %j',
    async (args) => {
      const client = fakeClient();
      const err = await codeOf(addAgentFile(client, 'agent_abc', args));
      expect(err).toBeInstanceOf(ToolError);
      expect(err.code).toBe('bad_input');
      expect(client.form).not.toHaveBeenCalled();
    },
  );

  it('requires a filename', async () => {
    const err = await codeOf(addAgentFile(fakeClient(), 'agent_abc', { text: 'a' }));
    expect(err.code).toBe('bad_input');
  });
});

describe('removeAgentFile', () => {
  it('removes by filename using the listed filepath', async () => {
    const client = fakeClient();
    const out = await removeAgentFile(client, 'agent_abc', 'b.pdf');
    expect(out).toEqual({ agent: { id: 'agent_abc', name: 'Helper' }, removed: 'f2' });
    const del = client.calls.find((c) => c.method === 'DELETE');
    expect(del.opts.body).toEqual({
      files: [{ file_id: 'f2', filepath: '/uploads/u/b.pdf' }],
      agent_id: 'agent_abc',
      tool_resource: 'file_search',
    });
  });

  it('removes by file id', async () => {
    const out = await removeAgentFile(fakeClient(), 'agent_abc', 'f1');
    expect(out).toMatchObject({ removed: 'f1' });
  });

  it('throws file_not_found for an unknown name', async () => {
    const client = fakeClient();
    const err = await codeOf(removeAgentFile(client, 'agent_abc', 'nope.txt'));
    expect(err).toBeInstanceOf(ToolError);
    expect(err.code).toBe('file_not_found');
    expect(client.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  const codeFileOnly = {
    ...AGENT,
    tool_resources: { file_search: { file_ids: ['f1'] }, execute_code: { file_ids: ['f2'] } },
  };

  it('does not "remove" a file that is not a knowledge file', async () => {
    const client = fakeClient(FILES, { expanded: codeFileOnly });
    const err = await codeOf(removeAgentFile(client, 'agent_abc', 'b.pdf'));
    expect(err).toBeInstanceOf(ToolError);
    expect(err.code).toBe('file_not_found');
    expect(client.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('falls back to the listed files when /expanded is 403', async () => {
    const client = fakeClient(FILES, {
      expanded: new LibreError('Forbidden', { status: 403 }),
    });
    expect(await removeAgentFile(client, 'agent_abc', 'b.pdf')).toMatchObject({ removed: 'f2' });
  });

  it.each([null, ''])(
    'treats an empty DELETE answer (%j, as on 204) as file_not_removed',
    async (body) => {
      const client = fakeClient(FILES, { deleted: body });
      const err = await codeOf(removeAgentFile(client, 'agent_abc', 'a.txt'));
      expect(err).toBeInstanceOf(ToolError);
      expect(err.code).toBe('file_not_removed');
    },
  );

  it('refuses an ambiguous filename', async () => {
    const dup = [FILES[0], { ...FILES[0], file_id: 'f3' }];
    const err = await codeOf(removeAgentFile(fakeClient(dup), 'agent_abc', 'a.txt'));
    expect(err.code).toBe('file_ambiguous');
  });
});
