/**
 * The sections of Model providers, grouped as the menu shows them: model guides, then one
 * section per kind of model access (the official subscriptions, API endpoints,
 * connector launch environments).
 */
export const providerTabGroups = [
  { id: "execution", tabs: ["guides"] },
  { id: "sources", tabs: ["subscriptions", "endpoints", "environments"] },
] as const;

export type ProviderTabGroup = (typeof providerTabGroups)[number];

export type ProviderTab = ProviderTabGroup["tabs"][number];

/** Every section, in menu order. */
export const providerTabs: readonly ProviderTab[] = providerTabGroups.flatMap(
  (group) => group.tabs,
);

/** The sections that list providers, which the runtime and device filters narrow. */
export const filteredProviderTabs: readonly ProviderTab[] =
  providerTabGroups[1].tabs;

/** The section an address names; subscriptions when it names no current section. */
export function providerTabFrom(value: string | undefined): ProviderTab {
  return providerTabs.find((tab) => tab === value) ?? "subscriptions";
}
