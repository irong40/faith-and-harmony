import { Helmet } from 'react-helmet-async';

const SITE_URL = import.meta.env.VITE_PUBLIC_URL || 'https://www.faithandharmonyllc.com';
const TITLE = 'Faith and Harmony LLC | Drone, Cybersecurity and Contract Services';
const DESCRIPTION = 'Veteran-owned company in Chesapeake, Virginia. Drone services, cybersecurity, business technology and contract support for government and commercial buyers.';
const SHARE_IMAGE = `${SITE_URL}/assets/landing/fh-share.jpg`;

export default function LandingPageHelmet() {
  return (
    <Helmet>
      <title>{TITLE}</title>
      <meta name="description" content={DESCRIPTION} />
      <meta name="robots" content="index, follow" />
      <link rel="canonical" href={SITE_URL} />

      <meta property="og:type" content="website" />
      <meta property="og:url" content={SITE_URL} />
      <meta property="og:title" content={TITLE} />
      <meta property="og:description" content={DESCRIPTION} />
      <meta property="og:image" content={SHARE_IMAGE} />
      <meta property="og:image:width" content="1200" />
      <meta property="og:image:height" content="630" />
      <meta property="og:site_name" content="Faith and Harmony LLC" />

      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={TITLE} />
      <meta name="twitter:description" content={DESCRIPTION} />
      <meta name="twitter:image" content={SHARE_IMAGE} />
    </Helmet>
  );
}
