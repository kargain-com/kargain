/**
 * Install Mini DOM before react-dom reads canUseDOM / input-event support.
 */
import { installListingBuyPanelDom } from "./listing-buy-panel-dom.ts";

export const listingEditDom = installListingBuyPanelDom();
