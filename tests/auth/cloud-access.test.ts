import {
  cloudBotId,
  cloudRepositoryIdentifier,
  cloudSessionStatus,
  cloudWebUrl,
  getCloudSession,
  listCloudMessages,
  listCloudRepositories,
  listCloudSessions,
  sendCloudHandoff,
} from '@api/cloudSessions';
import {
  connectCloud,
  disconnectCloud,
  initializeCloudAccess,
  removeCloudBotMapping,
  saveCloudBotMapping,
  useCloudAccess,
} from '@auth/cloudAccess';
import { deleteSecret, getSecret, storeSecret } from '@auth/keychain';
import { statusLabels } from '@theme/tokens';

jest.mock('@auth/keychain', () => ({
  deleteSecret: jest.fn(async () => {}),
  getSecret: jest.fn(async () => null),
  storeSecret: jest.fn(async () => {}),
}));

const credential = ['cog', 'test', 'placeholder'].join('_');
const org = 'org-cloud-test';
const creator = 'bot-123';
const example = {
  session_id: 'abcdef',
  title: 'Demo',
  status: 'running',
  status_detail: 'waiting_for_user',
  url: 'https://app.devin.ai/sessions/abcdef',
  user_id: creator,
};

function json(data: unknown): Response {
  return { ok: true, status: 200, json: async () => data } as Response;
}

describe('Cloud access', () => {
  const fetchMock = jest.spyOn(globalThis, 'fetch');

  beforeAll(async () => {
    await initializeCloudAccess();
  });

  beforeEach(() => fetchMock.mockReset());
  afterEach(async () => disconnectCloud());
  afterAll(() => fetchMock.mockRestore());

  it('does not send any Cloud requests without explicit opt-in', async () => {
    expect(getSecret).toHaveBeenCalledWith('otterin.cloud.pat.v1');
    expect(useCloudAccess.getState().enabled).toBe(false);
    await expect(listCloudSessions()).rejects.toThrow('Cloud access is off.');
    await expect(listCloudRepositories()).rejects.toThrow('Cloud access is off.');
    await expect(getCloudSession('abcdef')).rejects.toThrow('Cloud access is off.');
    await expect(listCloudMessages('abcdef')).rejects.toThrow('Cloud access is off.');
    await expect(connectCloud('not a token', org)).rejects.toThrow('Enter a Devin');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('saves opted-in credentials without sending a request and validates paginated v3 reads', async () => {
    await connectCloud(credential, org);
    expect(storeSecret).toHaveBeenCalledWith(
      'otterin.cloud.pat.v1',
      JSON.stringify({ pat: credential, orgId: org }),
    );
    expect(useCloudAccess.getState().enabled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock
      .mockResolvedValueOnce(
        json({
          items: [{ ...example, user_id: null, service_user_id: 'service-user-test' }],
          has_next_page: true,
          end_cursor: 'a?b',
        }),
      )
      .mockResolvedValueOnce(json({ items: [] }))
      .mockResolvedValueOnce(json(example))
      .mockResolvedValueOnce(
        json({ items: [{ event_id: '1', source: 'devin', message: 'Hi', created_at: 1 }] }),
      )
      .mockResolvedValueOnce(json({ items: [{ ...example, status: 123 }] }));

    const first = await listCloudSessions();
    const [serviceSession] = first.items;
    if (!serviceSession) throw new Error('Expected a service user session.');
    const mappings = [{ label: 'Test Bot', id: 'service-user-test' }];
    expect(cloudBotId(serviceSession, [])).toBeUndefined();
    expect(cloudBotId(serviceSession, mappings)).toBe('service-user-test');
    expect(cloudBotId({ ...serviceSession, bot_id: 'bot-456' }, mappings)).toBe('bot-456');
    await expect(listCloudSessions(first.end_cursor ?? undefined)).resolves.toEqual({
      items: [],
      has_next_page: false,
    });
    const detail = await getCloudSession('abcdef');
    expect(cloudBotId(detail, [{ label: 'Known Bot', id: creator }])).toBe(creator);
    expect(cloudBotId(detail, [])).toBeUndefined();
    expect(cloudBotId({ ...detail, bot_id: 'bot-456' }, [])).toBe('bot-456');
    expect(cloudBotId({ ...detail, user_id: 'regular-user' }, mappings)).toBeUndefined();
    expect(cloudSessionStatus(detail)).toBe(statusLabels.waitingForResponse);
    expect(cloudWebUrl(detail.url)).toBe(example.url);
    expect(cloudWebUrl('https://app.devin.ai.example.com/sessions/a')).toBeUndefined();
    expect(cloudWebUrl('https://foo@app.devin.ai/sessions/a')).toBeUndefined();
    expect(cloudWebUrl('blob:https://app.devin.ai/session')).toBeUndefined();
    expect(cloudWebUrl('http://app.devin.ai/sessions/a')).toBeUndefined();
    expect(cloudWebUrl('https://app.devin.ai:444/sessions/a')).toBeUndefined();
    await expect(listCloudMessages('devin-abcdef')).resolves.toMatchObject({
      items: [{ message: 'Hi' }],
    });
    await expect(listCloudSessions()).rejects.toThrow('unexpected response');
    await expect(getCloudSession('../admin')).rejects.toThrow();

    const base = 'https://api.devin.ai/v3/organizations/org-cloud-test/sessions';
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${base}?first=50`,
      `${base}?first=50&after=a%3Fb`,
      `${base}/devin-abcdef`,
      `${base}/devin-abcdef/messages?first=50`,
      `${base}?first=50`,
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      `${base}?first=50`,
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${credential}` }),
        redirect: 'error',
      }),
    );
  });

  it('securely saves, edits, and removes attribution mappings without sending requests', async () => {
    await connectCloud(credential, org);
    await saveCloudBotMapping(' Test Bot ', ' service-user-test ');
    expect(storeSecret).toHaveBeenLastCalledWith(
      'otterin.cloud.pat.v1',
      JSON.stringify({
        pat: credential,
        orgId: org,
        botMappings: [{ label: 'Test Bot', id: 'service-user-test' }],
      }),
    );
    await saveCloudBotMapping('Renamed Bot', 'user-test', 'Test Bot');
    expect(useCloudAccess.getState().botMappings).toEqual([
      { label: 'Renamed Bot', id: 'user-test' },
    ]);
    await removeCloudBotMapping('Renamed Bot');
    expect(useCloudAccess.getState().botMappings).toEqual([]);
    await saveCloudBotMapping('Test Bot', 'service-user-test');
    await disconnectCloud();
    expect(useCloudAccess.getState().botMappings).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects duplicate Bot labels and IDs without overwriting either mapping', async () => {
    await connectCloud(credential, org);
    await saveCloudBotMapping('First Bot', 'user-first');
    await saveCloudBotMapping('Second Bot', 'user-second');
    const writes = jest.mocked(storeSecret).mock.calls.length;

    await expect(saveCloudBotMapping(' Second Bot ', 'user-first', 'First Bot')).rejects.toThrow(
      'That Bot label is already in use.',
    );
    await expect(saveCloudBotMapping('First Bot', ' user-second ', 'First Bot')).rejects.toThrow(
      'That Devin user ID is already mapped.',
    );
    await expect(saveCloudBotMapping('Second Bot', 'user-third')).rejects.toThrow(
      'That Bot label is already in use.',
    );
    expect(storeSecret).toHaveBeenCalledTimes(writes);
    expect(useCloudAccess.getState().botMappings).toEqual([
      { label: 'First Bot', id: 'user-first' },
      { label: 'Second Bot', id: 'user-second' },
    ]);
    await expect(
      saveCloudBotMapping('First Bot', 'user-first', 'First Bot'),
    ).resolves.toBeUndefined();
  });

  it('aborts requests and stops new reads as soon as sign-out begins', async () => {
    await connectCloud(credential, org);
    let finish: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const running = listCloudSessions();
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);

    const signOut = disconnectCloud();
    expect(signal?.aborted).toBe(true);
    await expect(getCloudSession('abcdef')).rejects.toThrow('Cloud access is off.');
    finish(json({ items: [example] }));
    await expect(running).rejects.toThrow('Could not read');
    await signOut;
    expect(deleteSecret).toHaveBeenCalledWith('otterin.cloud.pat.v1');
    expect(useCloudAccess.getState().enabled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('posts only the exact confirmed text to the requested v3 target', async () => {
    const preview = 'Repository: mark/repo\nBranch: feature\n\nContinue.';
    await expect(sendCloudHandoff(preview)).rejects.toThrow('Cloud access is off');
    await connectCloud(credential, org);
    await expect(sendCloudHandoff('   ')).rejects.toThrow('Enter a short handoff summary');
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json(example)).mockResolvedValueOnce(json(example));

    await sendCloudHandoff(preview);
    await sendCloudHandoff(preview, 'abcdef');
    expect(
      fetchMock.mock.calls.map(([uri, request]) => [uri, request?.method, request?.body]),
    ).toEqual([
      [
        'https://api.devin.ai/v3/organizations/org-cloud-test/sessions',
        'POST',
        JSON.stringify({ prompt: preview }),
      ],
      [
        'https://api.devin.ai/v3/organizations/org-cloud-test/sessions/devin-abcdef/messages',
        'POST',
        JSON.stringify({ message: preview }),
      ],
    ]);
  });

  it('lists paginated v3 repositories without indexing status and prefers repo_full_name', async () => {
    await connectCloud(credential, org);
    const repoWithFullName = {
      provider_repository_id: 'repo-1',
      git_connection_id: 'conn-1',
      git_connection_host: 'github.com',
      repo_name: 'Otterin',
      repo_path: 'fenner888/Otterin',
      repo_full_name: 'fenner888/Otterin',
    };
    const repoFallback = {
      provider_repository_id: 'repo-2',
      git_connection_id: 'conn-1',
      repo_name: 'Push',
      repo_path: 'fenner888/Push',
      repo_full_name: null,
    };
    const longFullName = `gitlab.example.com/${'subgroup/'.repeat(30)}repo`;
    const repoLong = {
      provider_repository_id: 'repo-3',
      git_connection_id: 'conn-2',
      git_connection_host: 'gitlab.example.com',
      repo_name: 'repo',
      repo_path: longFullName,
      repo_full_name: longFullName,
    };
    fetchMock
      .mockResolvedValueOnce(
        json({ items: [repoWithFullName, repoLong], has_next_page: true, end_cursor: 'next/1' }),
      )
      .mockResolvedValueOnce(json({ items: [repoFallback], has_next_page: false }))
      .mockResolvedValueOnce({ ok: false, status: 500 } as Response);

    const first = await listCloudRepositories();
    expect(first.items).toHaveLength(2);
    expect(cloudRepositoryIdentifier(first.items[0]!)).toBe('fenner888/Otterin');
    expect(cloudRepositoryIdentifier(first.items[1]!)).toBe(longFullName);

    const second = await listCloudRepositories(first.end_cursor ?? undefined);
    expect(cloudRepositoryIdentifier(second.items[0]!)).toBe('fenner888/Push');

    await expect(listCloudRepositories()).rejects.toThrow('Could not load repositories from Devin.');

    const base = 'https://api.devin.ai/v3/organizations/org-cloud-test/repositories';
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${base}?first=100&load_indexing_status=false`,
      `${base}?first=100&load_indexing_status=false&after=next%2F1`,
      `${base}?first=100&load_indexing_status=false`,
    ]);
  });
});
