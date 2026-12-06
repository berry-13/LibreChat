# Port `packages.api.dist.index.countFormattedMessageTokens` to Rust

You're in a Rust crate (napi-rs) fast-anything generated for this: `/home/fleet/cow/worktrees/librechat/scorpionfish/.fast/ports/packages.api.dist.index.countFormattedMessageTokens`.
Write `countFormattedMessageTokens` in `src/lib.rs` so it behaves **exactly** like the JavaScript below, and runs fast.
Only edit files in this folder. Don't touch the JavaScript project.

## The original (packages/api/dist/index.cjs:123521)

```js
function countFormattedMessageTokens(message, encoding) {
	const countTokens = (text) => TokenizerSingleton.getTokenCount(text, encoding);
	const isClaude = encoding === "claude";
	let numTokens = 3;
	const processValue = (value) => {
		if (Array.isArray(value)) {
			for (const item of value) {
				if (item == null || typeof item !== "object") continue;
				const block = item;
				const type = block.type;
				if (typeof type !== "string") continue;
				if (type === librechat_data_provider.ContentTypes.THINK || type === librechat_data_provider.ContentTypes.ERROR || type === librechat_data_provider.ContentTypes.ACTIVITY_LABEL) continue;
				if (type === librechat_data_provider.ContentTypes.IMAGE_URL || type === "image" || type === librechat_data_provider.ContentTypes.IMAGE_FILE) {
					numTokens += estimateImageBlockTokens(block, isClaude);
					continue;
				}
				if (type === "document" || type === "file") {
					numTokens += estimateDocumentBlockTokens(block, isClaude, countTokens);
					continue;
				}
				if (type === "media") {
					numTokens += estimateMediaBlockTokens(block, isClaude, countTokens);
					continue;
				}
				/** OpenAI-compatible audio and video (OpenRouter, custom endpoints configured for media),
				*  priced like `media`: the generic branch below skips a nested payload object and would
				*  tokenize a bare data URL as text. */
				if (type === librechat_data_provider.ContentTypes.INPUT_AUDIO || type === librechat_data_provider.ContentTypes.VIDEO_URL) {
					numTokens += estimateTimedTokens(block);
					continue;
				}
				if (type === librechat_data_provider.ContentTypes.TOOL_CALL && block.tool_call != null) {
					const { name, args, output } = block.tool_call;
					if (typeof name === "string" && name) numTokens += countTokens(name);
					if (typeof args === "string" && args) numTokens += countTokens(args);
					if (typeof output === "string" && output) numTokens += countTokens(output);
					continue;
				}
				const nestedValue = item[type];
				if (nestedValue != null) processValue(nestedValue);
			}
			return;
		}
		if (typeof value === "string") numTokens += countTokens(value);
		else if (typeof value === "number") numTokens += countTokens(value.toString());
		else if (typeof value === "boolean") numTokens += countTokens(value.toString());
	};
	for (const [key, value] of Object.entries(message)) {
		processValue(value);
		if (key === "name") numTokens += 1;
	}
	return isClaude ? Math.ceil(numTokens * CLAUDE_TOKEN_CORRECTION) : numTokens;
}
```

## Helpers it calls

Port these as private Rust functions in the same crate (they stay in JavaScript for everyone else).

```js
	const countTokens = (text) => TokenizerSingleton.getTokenCount(text, encoding);
```

- `estimateImageBlockTokens`: read it in packages/api/dist/index.cjs
- `estimateDocumentBlockTokens`: read it in packages/api/dist/index.cjs
- `estimateTimedTokens`: read it in packages/api/dist/index.cjs
- `estimateMediaBlockTokens`: read it in packages/api/dist/index.cjs
- `isArray`: read it in packages/api/dist/index.cjs
## Real calls

fast-anything recorded 48 real calls (out of 60 while the app ran). A few:

```
countFormattedMessageTokens({ role: "user", content: "E2E_REPLY:round 0 user 1", messageId: "6df6958c-6aff-48…  ->  19
countFormattedMessageTokens({ role: "user", content: "E2E_REPLY:round 0 user 0", messageId: "c5ba4094-81cb-4b…  ->  19
countFormattedMessageTokens({ role: "user", content: "E2E_REPLY:round 0 user 2", messageId: "786df471-cb53-4a…  ->  37
countFormattedMessageTokens({ role: "user", content: "E2E_REPLY:round 2 user 1", messageId: "1cbec7e1-6b57-48…  ->  39
countFormattedMessageTokens({ role: "user", content: "E2E_REPLY:round 2 user 0", messageId: "aec3125b-cf26-4c…  ->  36
countFormattedMessageTokens({ role: "user", content: "E2E_REPLY:round 4 user 2", messageId: "8b45ce72-e87b-4d…  ->  37
countFormattedMessageTokens({ role: "user", content: "E2E_REPLY:round 4 user 1", messageId: "4809c0ff-780e-47…  ->  37
countFormattedMessageTokens({ role: "user", content: "E2E_REPLY:round 4 user 0", messageId: "7c12d832-f214-41…  ->  37
```

12 more recorded calls are held out: verify checks them too and reports a mismatch there without the values.

## Rules

- Same result for every input, edge cases included: empty input, zero, negatives, NaN and infinity, non-ASCII text, very long input. verify tests these too.
- JavaScript strings are UTF-16: `.length`, indexing and `charCodeAt` count UTF-16 code units. Use `s.encode_utf16()` for anything index- or length-based (bytes are fine after checking `is_ascii()`).
- JavaScript numbers are f64. Integer math is exact only up to 2^53; use `f64` unless the values are clearly small integers.
- Numbers must match within 1e-9 of their size (or of the largest value in the same array), and zeros keep their sign: -0 is not 0. Keep the same order of float operations.
- `.sum()` of an empty float iterator is -0.0 in Rust: start float sums with `fold(0.0, |a, x| a + x)`.
- Where JavaScript throws, return `Err(Error::from_reason(...))`.
- Each call crosses from JavaScript into Rust: keep conversions cheap, don't clone big inputs.
- Make it fast: no needless allocation, borrow, `with_capacity`, fast paths for common cases.
- Keep `#[napi(js_name = "countFormattedMessageTokens", catch_unwind)]` as it is.
- Note: calls countTokens, estimateImageBlockTokens, estimateDocumentBlockTokens, they get ported together with it.
- Note: no TypeScript types, types are inferred from recorded calls.

## Check

Run `cargo check` here. Then fast-anything builds the crate in release mode and replays all 60 recorded calls against it
(`fast-anything verify packages.api.dist.index.countFormattedMessageTokens`).
