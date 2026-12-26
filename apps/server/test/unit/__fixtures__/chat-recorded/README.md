# Recorded chat responses

Responses recorded from two OpenAI-compatible chat models ("model A" and "model B") served by one server, answering questions about synthetic notes written for the recording. `<label>.<NN>.sse` is the body of response `NN` of a label, and `<label>.json` lists the HTTP status and content type of each response.

How the files were cut down from the recordings:

- Each JSON event keeps only `model`, `choices` (each with only `index`, `delta` and `finish_reason`) and `usage`, with every token count set to 0. Response ids, creation times and other provider fields are removed, model names become `recorded-model-a` and `recorded-model-b`, and call ids are renumbered.
- A run of events that carry only text or reasoning keeps its first three and last three events. Events with a role, a tool call, a finish reason or usage, and `data: [DONE]`, are all kept.
- `b-b5-v1-02` keeps only its first 60 tool-call events.
- `a-ctx350` is a 400 sent before any streaming; its body is replaced by a bare error type.
- Some responses end with no finish reason or no `[DONE]` because the recording capped the output or the time; tests use them only as the shape of such a response.

| Label | Model | What it shows |
|---|---|---|
| `a-check`, `b-check` | A, B | The capability check: a call to `ping`, then the answer to the closing request |
| `a-step-limit`, `b-step-limit` | A, B | Every response of one question that reaches the step limit |
| `b-budget-exhausted` | B | Every response of one question that uses up the reading budget |
| `b-reads-used` | B | Every response of one question whose reads run out exactly |
| `a-resend` | A | Three responses of one question, the third with no text and no call, then the reply to a request that repeated the third byte for byte, recorded later |
| `a-cap12-b5-10` | A | A step that may call tools ends with no text and no call |
| `a-b5-24` | A | `length` with text and no call |
| `b-cap8-zh5-03` | B | `length` with no text and no call |
| `b-cap8-b8-02` | B | `length` in the middle of the 12th of 12 parallel calls |
| `b-closing-length` | B | A closing step cut by `length` |
| `b-closing-unfinished` | B | A closing step that stops after reasoning, with no finish reason and no `[DONE]` |
| `a-c1-none-07`, `a-cap16-b8-05` | A | Tool names with a marker or a suffix glued on |
| `a-cap8-b8-01`, `a-cap16-b5-01` | A | A `limit` argument the tool schema doesn't have |
| `a-d-08` | A | A tool call on a step sent without tools |
| `b-c1-none-02` | B | One event carrying two argument pieces of the same call |
| `b-b5-v1-02` | B | A response that only sends argument pieces |
| `a-ctx350` | A | A 400 before streaming, the conversation being too long for the model |
| `a-m-b5-02`, `b-m-b5-02` | A, B | Several sections of one note read in one call |

`model-strings.json` holds model-facing strings copied from the recorded requests: the system prompt, tool definitions, first user message and closing message sent with `a-step-limit`, `b-step-limit`, `b-budget-exhausted`, `b-reads-used` and `b-closing-length`, the strings of the capability check, and one recorded tool result of each kind. The other labels were recorded earlier, and their requests did not all carry these strings word for word; tests use them only for the shape of the responses. Tests compare the server's strings with this file, so changing one of them means recording again; the exceptions are the line on what chat can't read and the definitions of read_note_attachment and list_note_references, which were changed after the recording and are compared with copies in the tests.

Request bodies are not kept: they were recorded with other limits and `max_tokens`, so tests replay responses only.
