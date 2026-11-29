export class DuplicateJsonFieldError extends SyntaxError {}

/** Parse valid JSON without letting repeated object keys replace earlier values. */
export function parseUniqueJson(source: string): unknown {
	const parsed: unknown = JSON.parse(source);
	const stack: Array<{ keys: Set<string>; expectsKey: boolean } | null> = [];
	for (const match of source.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\],]/g)) {
		const token = match[0];
		if (token === '{') stack.push({ keys: new Set(), expectsKey: true });
		else if (token === '[') stack.push(null);
		else if (token === '}' || token === ']') stack.pop();
		else {
			const scope = stack[stack.length - 1];
			if (!scope) continue;
			if (token === ',') scope.expectsKey = true;
			else if (scope.expectsKey) {
				const key = JSON.parse(token) as string;
				if (scope.keys.has(key)) throw new DuplicateJsonFieldError('JSON contains duplicate fields.');
				scope.keys.add(key);
				scope.expectsKey = false;
			}
		}
	}
	return parsed;
}
