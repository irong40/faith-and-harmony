/**
 * Public company facts for the Faith and Harmony LLC homepage and its
 * structured data. Mirrors cowork-context/business-facts.md; change that file
 * first, then this one.
 *
 * SBA and Virginia SWaM are separate certifications from separate certifiers.
 * Keep them on separate lines and never merge the wording.
 */
export const COMPANY = {
  legalName: "Faith and Harmony LLC",
  phoneDisplay: "757.843.8772",
  phoneHref: "tel:7578438772",
  email: "info@faithandharmonyllc.com",
  city: "Chesapeake",
  state: "Virginia",
  uei: "JBPVN2EFN6S7",
  cage: "20CX8",
  // SAM.gov registration. Add a code here only after SAM.gov shows it.
  naicsPrimary: "541922",
  naicsOther: ["238990", "481219", "541370", "541380", "541512", "541620", "561621", "561710", "561990"],
  sbaSdvosb: "SBA-certified Service-Disabled Veteran-Owned Small Business (SDVOSB)",
  sbaVosb: "SBA-certified Veteran-Owned Small Business (VOSB)",
  swam: "Virginia SWaM certified, #845700",
  swamDesignations: "Small, Micro, Minority-Owned, Service-Disabled Veteran-Owned (Virginia SWaM)",
} as const;
