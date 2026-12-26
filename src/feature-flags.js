// Reversible UI feature flags aligned strictly with the project Canva deck, topic doc, FR-01..30, NFR-01..20 & DFD.
// Extra pilot/scaffolding features are temporarily hidden here (NOT deleted from code or backend).
// To restore every hidden feature instantly without editing code, append ?allFeatures=1 to the URL
// or run: localStorage.setItem('oms_all_features', '1'); location.reload();

const showAll = (() => {
  try {
    const q = new URLSearchParams(location.search).get('allFeatures');
    if (q === '1' || q === 'true') return true;
    if (q === '0' || q === 'false') return false;
    return localStorage.getItem('oms_all_features') === '1';
  } catch {
    return false;
  }
})();

export const FEATURES = {
  // Extra features NOT mentioned in Canva / Google Doc / FR-01..30 / NFR-01..20 / DFD (temporarily OFF):
  pilotOpeningStock: showAll || false,       // Pilot opening stock CSV + independent SHA-256 reconciliation
  shiftSignoff: showAll || false,            // Opening/closing shift snapshot sign-off
  partialAllocationOption: showAll || false, // Checkbox contradicting All-or-None (FR-06 / Class 3)
  selfServeInvitation: showAll || false,     // Self-serve "Accept invitation" button on welcome card
  headerCsvExport: showAll || false,         // Generic top-bar CSV Export button

  // Topic-aligned features (ON):
  inventoryPositionPanel: true,              // Canva Slide 8 & Topic 6.3: ATP != Inventory Position (IP)
  megaSaleSimulator: true,                   // Canva Slide 5 (P1) & Slide 11: Mega Sale Stress Test Simulator
  webhookSimulatorAndOutbox: true,           // Topic Class 1-4 & DFD Part 2/4: Mock Channel Webhook & Outbox Queue
  observabilityHealth: true,                 // NFR-19: 5-minute 5xx error rate health badge
};
