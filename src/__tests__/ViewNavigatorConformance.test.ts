/**
 * VirtualViewNavigator (asynchronous) behaves exactly like the synchronous
 * tree cursor it runs on. The same checks will cover the navigator over a
 * view in SQLite (B6).
 */
import { VirtualViewNavigator, WithCategories, WithDocuments } from "../core/indexing/virtualviews";
import { buildConformanceView, describeAsyncNavigatorConformance } from "./_helpers/asyncNavigatorConformance";

describe("VirtualViewNavigator conformance", () => {
  describeAsyncNavigatorConformance(async (docs, options) => {
    const view = buildConformanceView(docs);
    return new VirtualViewNavigator(
      view,
      view.getRoot(),
      options.withCategories ? WithCategories.YES : WithCategories.NO,
      options.withDocuments ? WithDocuments.YES : WithDocuments.NO,
    );
  });
});
