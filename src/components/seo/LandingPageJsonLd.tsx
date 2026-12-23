import { COMPANY } from '@/lib/companyFacts';

// Drone package prices and the drone FAQ live on sentinelaerialinspections.com.
// This page describes the parent company, so its markup does too.
const organizationSchema = {
  "@context": "https://schema.org",
  "@type": "ProfessionalService",
  "name": COMPANY.legalName,
  "legalName": COMPANY.legalName,
  "description": "Veteran-owned company providing drone services, cybersecurity, business technology, contract support, and training and consulting.",
  "url": "https://www.faithandharmonyllc.com",
  "telephone": "+17578438772",
  "email": COMPANY.email,
  "foundingDate": "2025-05-22",
  "address": {
    "@type": "PostalAddress",
    "addressLocality": COMPANY.city,
    "addressRegion": "VA",
    "addressCountry": "US"
  },
  "areaServed": ["Hampton Roads, VA", "Richmond, VA", "Outer Banks, NC"],
  "identifier": [
    { "@type": "PropertyValue", "propertyID": "UEI", "value": COMPANY.uei },
    { "@type": "PropertyValue", "propertyID": "CAGE", "value": COMPANY.cage }
  ],
  "naics": COMPANY.naicsPrimary,
  "founder": {
    "@type": "Person",
    "name": "Dr. Adam Pierce",
    "jobTitle": "Owner"
  },
  "subOrganization": {
    "@type": "LocalBusiness",
    "name": "Sentinel Aerial Inspections",
    "url": "https://sentinelaerialinspections.com"
  },
  "hasOfferCatalog": {
    "@type": "OfferCatalog",
    "name": "Services",
    "itemListElement": [
      "Drone services",
      "Cybersecurity",
      "Business technology",
      "Contract support",
      "Training and consulting"
    ].map((name) => ({ "@type": "Offer", "itemOffered": { "@type": "Service", "name": name } }))
  }
};

export default function LandingPageJsonLd() {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationSchema) }}
    />
  );
}
