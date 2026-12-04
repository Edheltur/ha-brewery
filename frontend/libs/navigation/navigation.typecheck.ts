import { createNavigation } from "@ha-brewery/navigation";

export function checkNavigation() {
  const navigation = createNavigation<{ name: "home" } | { name: "detail"; id: number }>({
    name: "home",
  });
  navigation.push({ name: "detail", id: 1 });
  // @ts-expect-error The consumer declares the permitted screens.
  navigation.push({ name: "unknown" });
  // @ts-expect-error The detail screen requires an ID.
  navigation.replace({ name: "detail" });
  // @ts-expect-error Consumers change the store through navigation operations.
  navigation.state.set({ screen: { name: "home" }, canBack: false, canForward: false });
}
