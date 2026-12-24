/**
 * The navigator of a view in memory keeps the navigator contract (see
 * _helpers/asyncNavigatorConformance): the same checks run for the view
 * kept in SQLite (SqlViewNavigator.test.ts).
 */
import { CategorizationStyle, ColumnSorting } from "../core/indexing/virtualviews";
import { describeAsyncNavigatorConformance, inMemoryBackend, mixedLevelsVariant } from "./_helpers/asyncNavigatorConformance";

describe("VirtualViewNavigator conformance", () => {
  describeAsyncNavigatorConformance(inMemoryBackend);
});

for (const style of [CategorizationStyle.DOCUMENT_THEN_CATEGORY, CategorizationStyle.CATEGORY_THEN_DOCUMENT]) {
  describe(`VirtualViewNavigator conformance with documents next to sub-categories (${style})`, () => {
    describeAsyncNavigatorConformance(inMemoryBackend, mixedLevelsVariant(style, ColumnSorting.ASCENDING, ColumnSorting.DESCENDING));
  });
}
