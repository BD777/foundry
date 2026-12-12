import type { ConnectorCatalogView } from "@bd777/foundry-protocol";
import { getConnectorCatalog } from "../../api";
import { defineLiveResource } from "../define";

/**
 * The connectors the person can use: built-in ones and those connector
 * extensions on their devices provide, with the restricted ones and skill
 * bundles. The server announces nothing; the page reads it as it opens, and
 * again after what changes it (an extension installed: the page asks for a
 * faster poll until the new tab is listed).
 */
export const connectorCatalog = defineLiveResource<ConnectorCatalogView>({
  name: "connectorCatalog",
  scope: "account",
  read: () => getConnectorCatalog(),
  fallback: { whileStreamDown: false },
});
