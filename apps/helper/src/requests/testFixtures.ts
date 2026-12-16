import type { RequestSummary, RequestThreadView } from './requestsStore';

const A = '11111111-1111-4111-8111-111111111111';

/** Test data shaped like the API's answers (apps/api/src/services/assistRequests). */
export function summary(over: Partial<RequestSummary> = {}): RequestSummary {
  return {
    id: A,
    number: 'T-1042',
    subject: 'Printer offline',
    state: 'open',
    createdAt: '2026-12-07T10:02:00.000Z',
    lastActivityAt: '2026-12-07T10:09:00.000Z',
    unread: false,
    lastReplyBy: null,
    ...over,
  };
}

export function thread(over: Partial<RequestSummary & { activitySeq: string }> = {}): RequestThreadView {
  return {
    request: { ...summary(over), activitySeq: over.activitySeq ?? '3' },
    messages: [
      { id: over.id ?? A, from: 'you', authorName: 'Dana', body: 'The printer is offline.', createdAt: '2026-12-07T10:02:00.000Z', attachments: [] },
      { id: 'c1', from: 'staff', authorName: 'Sam Rivera', body: 'Are you near it?', createdAt: '2026-12-07T10:09:00.000Z', attachments: [] },
    ],
    truncated: false,
    live: null,
    cursor: 'x',
  };
}


export function technicianThread(name = 'Sam'): RequestThreadView {
  const base = thread();
  return {
    ...base,
    request: { ...base.request, startedBy: { name } },
    messages: [
      { id: 'c1', from: 'staff', authorName: name, body: 'Can you check the printer?', createdAt: base.request.createdAt, attachments: [] },
    ],
  };
}
