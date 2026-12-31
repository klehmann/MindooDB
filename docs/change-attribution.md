# Change Attribution (AI agents)

Every MindooDB entry is signed by a user key, so the history already says *who* wrote a change. Change attribution adds *how*: a change can be marked as produced by an AI agent acting on that user's behalf, for example the built-in Haven assistant or an external WebMCP/MCP client. History views can then show "Alice (AI agent)" instead of just "Alice".

## Where it is stored

The attribution is written into the **message of the Automerge change** that forms the encrypted payload of every `doc_create`, `doc_change`, `doc_delete` and `doc_undelete` entry. It is **not** a field of the plaintext `StoreEntryMetadata`.

That placement is deliberate:

- **Private:** it is encrypted together with the document payload. Sync servers that hold no document keys cannot see which documents an agent touched.
- **Tamper-evident:** the entry signature covers the encrypted payload, so the attribution cannot be added, removed or changed after the fact without invalidating the entry.
- **Durable:** snapshots (`Automerge.save`) keep the change history including messages, and history copies (`copyDocumentTo` with `mode: "history"`) carry the original change bytes along.
- **Compatible:** runtimes that know nothing about attribution ignore the message. No store, sync or server change is needed.

The message is a small JSON object under one reserved key, so ordinary commit messages are never misread:

```json
{"mindoo.attribution":{"v":1,"kind":"agent","via":"haven-assistant","app":"todos","tool":"todo_create","model":"…","runId":"…","confirmed":true}}
```

## The type

```typescript
interface ChangeAttribution {
  v: number;                 // format version, currently 1
  kind: "agent";             // what produced the change
  via: "haven-assistant" | "webmcp" | "mcp" | string; // channel the agent used
  app?: string;              // application whose tool wrote the change
  tool?: string;             // tool name
  model?: string;            // language model, when the writer knows it
  runId?: string;            // groups the changes of one agent run
  confirmed?: boolean;       // the user confirmed the tool call before it ran
}
```

Fields are short labels. Never put prompts, tool inputs or document content into them. Labels are trimmed and capped at 128 characters, empty ones are dropped, and the whole message is limited to 1024 characters. A malformed attribution (missing `via`, other `kind`) makes the write throw before anything is stored, so a caller never silently writes an unattributed agent change.

## Writing

Pass `attribution` (the `v` field is optional) to any write:

```typescript
const attribution = { kind: "agent", via: "haven-assistant", app: "todos", tool: "todo_create", runId };

const doc = await db.createDocument({ initialValues: { title: "Buy milk" }, attribution });
await db.changeDoc(doc, (d) => { d.getData().done = true; }, { attribution });
await db.applyDocumentUpdate(doc, { set: { title: "Buy oat milk" } }, { attribution });
await db.deleteDocument(doc.getId(), { attribution });
await db.undeleteDocument(doc.getId(), { attribution });
```

| API | Option |
| --- | --- |
| `createDocument`, `createDocuments` (per input) | `CreateOptions.attribution` |
| `changeDoc`, `changeDocs` | `ChangeOptions.attribution` |
| `applyDocumentUpdate`, `applyDocumentUpdates`, `applyJsonPatch`, `applyTextPatch`, `applyRichTextPatch`, `applyRichTextStepsPatch` | last argument `PatchOptions.attribution` |
| `deleteDocument`, `deleteDocuments` | `DeleteOptions.attribution` |
| `undeleteDocument`, `undeleteDocuments` | `UndeleteOptions.attribution` |
| `addRecipients`, `removeRecipients`, `setRecipients` | `RecipientChangeOptions.attribution` |

Notes:

- **Convergent custom ids:** `createDocument({ id })` without `assumeUniqueId` starts with fixed seed bytes shared by all replicas, so that `doc_create` entry cannot carry an attribution. Values written afterwards (or the extra `initialValues` change of `createDocuments`) do.
- **Raw Automerge changes:** `applyAutomergeChanges` stores the change bytes a client produced. Their message is whatever that client set; MindooDB cannot add an attribution without changing the change hash. A client that wants its changes attributed writes the message itself, e.g. `Automerge.change(doc, encodeChangeAttribution(attribution), fn)`.
- **Flatten copies** (`copyDocumentTo` default mode) create a new document written by the copying user; they carry no attribution.

## Reading

`iterateDocumentHistory()` decrypts every entry anyway, so it reports the attribution for free:

```typescript
for await (const entry of db.iterateDocumentHistory(docId)) {
  if (entry.attribution) {
    console.log(`${entry.changeCreatedByPublicKey} via ${entry.attribution.via} (${entry.attribution.tool})`);
  }
}
```

- `getDocumentHistoryPage()` stays metadata-only by default. With `{ includeAttribution: true }` it loads, verifies and decrypts the returned entries (bounded by `limit`) and fills `entry.attribution`. Entries whose signature does not verify or that this replica cannot decrypt report none.
- `describeDocumentDagEntry()` returns `decodedChange.attribution` next to the raw `decodedChange.message`.
- `decodeChangeAttribution(message)` and `encodeChangeAttribution(attribution)` are exported for code that handles Automerge messages itself. Decoding is tolerant: absent, foreign, broken or oversized messages yield `undefined`, unknown fields are ignored.

Entries written before attribution existed, ordinary user changes and snapshot entries have no `attribution`.

## In a draft

Agent changes can be collected in a [draft](drafts.md) first: they stay on
the device until a person commits or discards them. The attribution is part
of each entry and survives the commit unchanged, so the history index shows
the agent runs once they are committed.

## In the history index

The [history index](history-index.md) can merge the changes of one agent run
into a single version (`historySetup.coalesceAgentRuns: true`):

- Consecutive changes of a document with the same `runId` and the same
  signing key become one version, stamped with the time of the last change.
  An agent that sets stage, amount and owner in three tool calls then counts
  as one change in `changeStats`, `transitions` and `durations`.
- Changes without a `runId` (ordinary user changes, agents that set none)
  are never merged, and a deletion or undeletion ends a run. Merging by time
  (`coalesceSeconds`) would not separate agent and user: both sign with the
  user's key.
- The run id is read in the materialization worker from the decrypted
  change, so it never appears in plaintext metadata or index rows.
- `asOf` and `compareAt` stay exact: a version remembers where its run
  began, and documents whose run spans the requested point in time are
  replayed for that point.

Write one `runId` per agent request (all tool calls of one assistant
answer), so a run is what a person would call one change. Use
`generateObjectId()` for it: unique and in time order like document ids
(the first 8 hex characters are the creation time). Haven does so for its
assistant and jobs, and for agents outside Haven (WebMCP, MCP through Haven
Desktop) it keeps one run id per agent session (an MCP connection), renewed
after two minutes without a tool call.

### Agent activity across a database

The history index also keeps the attribution (see
[Agent activity](history-index.md#agent-activity-dbagentruns)):

- `db.agentRuns({ range, app, via, docId })`: every agent run, newest first,
  with the documents, top-level fields and tools it changed, from a run
  index that sees every agent change on every document (not only the
  tracked fields).
- `db.queryHistory({ agent: true })`: the values agents set, each row with
  its `agent` (via, app, tool, model, runId, confirmed).
- `db.changeStats({ groupBy: "_agent" | "_app" | "_tool" | "_runId" })`.

It needs an enabled `historySetup` and covers what this device can decrypt.
For a single document without the index, use `iterateDocumentHistory()` as
above.

## Trust model

The signature proves which user key wrote a change. The attribution is that user's runtime stating how the change came about. It is reliable against outsiders (they cannot forge or strip it), but it is a self-declaration of the writer: a modified client could leave it out or set it. Treat it as an honest-runtime label for transparency, not as proof that no agent was involved.
