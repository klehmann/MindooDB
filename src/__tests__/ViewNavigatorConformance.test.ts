/**
 * The navigator of a view in memory keeps the navigator contract (see
 * _helpers/asyncNavigatorConformance): the same checks run for the view
 * kept in SQLite (SqlViewNavigator.test.ts).
 */
import { describeAsyncNavigatorConformance, inMemoryBackend } from "./_helpers/asyncNavigatorConformance";

describe("VirtualViewNavigator conformance", () => {
  describeAsyncNavigatorConformance(inMemoryBackend);
});
