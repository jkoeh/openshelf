const values = new Map<string, string | number>();

export const clearStorage = () => values.clear();

export function createMMKV() {
	return {
		getString(key: string) {
			const value = values.get(key);
			return typeof value === "string" ? value : undefined;
		},
		getNumber(key: string) {
			const value = values.get(key);
			return typeof value === "number" ? value : undefined;
		},
		set(key: string, value: string | number) {
			values.set(key, value);
		},
	};
}
