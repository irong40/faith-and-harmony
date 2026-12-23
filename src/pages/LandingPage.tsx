import { Link } from "react-router-dom";
import LandingPageHelmet from "@/components/seo/LandingPageHelmet";
import LandingPageJsonLd from "@/components/seo/LandingPageJsonLd";
import RequestQuoteForm from "@/components/landing/RequestQuoteForm";
import { COMPANY } from "@/lib/companyFacts";
import "./landing.css";

type Service = {
  name: string;
  division?: string;
  desc: string;
  items: string[];
  link: { label: string; href: string; external?: boolean };
};

const SERVICES: Service[] = [
  {
    name: "Drone Services",
    division: "Sentinel Aerial Inspections",
    desc: "Aerial photography, mapping and 3D models for property owners, builders, churches and public agencies. Every flight is flown by an FAA Part 107 certified remote pilot.",
    items: [
      "Aerial photo and video",
      "Roof documentation",
      "Orthomosaic maps and 3D models",
      "Construction progress documentation",
    ],
    link: { label: "Visit Sentinel Aerial", href: "https://sentinelaerialinspections.com", external: true },
  },
  {
    name: "Cybersecurity",
    desc: "Security assessments and compliance documentation, led by a CISSP and CISA with a military and defense industry background.",
    items: [
      "Security control assessments",
      "Risk and gap reviews",
      "Policies and system security plans",
      "Security awareness training",
    ],
    link: { label: "Ask about cybersecurity", href: "#contact" },
  },
  {
    name: "Business Technology",
    desc: "Custom software, workflow automation and AI tools. We build the systems that run our own company, and we build them for clients.",
    items: ["Business process automation", "AI workflow integration", "Custom web applications"],
    link: { label: "Ask about technology", href: "#contact" },
  },
  {
    name: "Contract Support",
    desc: "Equipment, facility and support services for government and commercial buyers. We hold the contract, manage the work and stay your single point of contact. Qualified partners perform the trade work.",
    items: ["Equipment rental and leasing", "Janitorial and facility services", "General support services"],
    link: { label: "Send a requirement", href: "#contact" },
  },
  {
    name: "Training and Consulting",
    desc: "Practical help for organizations starting a drone program or tightening the way work gets done.",
    items: ["Drone program setup", "Part 107 compliance guidance", "Operational workflows"],
    link: { label: "Ask about training", href: "#contact" },
  },
];

export default function LandingPage() {
  return (
    <div className="fh-landing">
      <a href="#main-content" className="fh-skip-link">Skip to content</a>
      <LandingPageHelmet />
      <LandingPageJsonLd />

      <nav className="fh-nav" aria-label="Main">
        <div className="fh-container fh-nav-inner">
          <div className="fh-nav-brand">
            <span className="fh-nav-logo">Faith and Harmony</span>
            <span className="fh-nav-llc">LLC</span>
          </div>
          <div className="fh-nav-links">
            <a href="#services">Services</a>
            <a href="#government">Government</a>
            <a href="#about">About</a>
            <a href="#contact">Contact</a>
            <a href={COMPANY.phoneHref} className="fh-nav-phone">{COMPANY.phoneDisplay}</a>
            <Link to="/auth" className="fh-nav-login">Client Portal</Link>
          </div>
        </div>
      </nav>

      <header className="fh-hero" id="main-content">
        <div className="fh-hero-glow" />
        <div className="fh-container fh-hero-grid">
          <div className="fh-hero-content">
            <h1 className="fh-hero-title">
              Faith and Harmony
              <span className="fh-hero-accent">Limited Liability Company</span>
            </h1>
            <p className="fh-hero-desc">
              Drone services, cybersecurity, business technology and contract support
              from one veteran-owned company in Chesapeake, Virginia.
            </p>
            <div className="fh-hero-actions">
              <a href="#contact" className="fh-btn fh-btn-primary">Request a Quote</a>
              <a href="#government" className="fh-btn fh-btn-outline">Government Buyers</a>
            </div>
          </div>
          <aside className="fh-hero-panel" aria-label="Certifications and registration">
            {/* Official SBA and Virginia SBSD artwork: scale in proportion, never recolor or crop.
                SBA allows these icons on the company website, not in ads or on letterhead. */}
            <div className="fh-certs">
              <img src="/assets/landing/sba-sdvosb-certified.png" width={480} height={600}
                alt="U.S. Small Business Administration: Service-Disabled Veteran-Owned Certified" />
              <img src="/assets/landing/sba-vosb-certified.png" width={480} height={600}
                alt="U.S. Small Business Administration: Veteran-Owned Certified" />
              <img className="fh-cert-wide" src="/assets/landing/swam-certified.png" width={960} height={372}
                alt="Certified SWaM by the Virginia Department of Small Business and Supplier Diversity" />
            </div>
            <dl>
              <div><dt>UEI</dt><dd className="fh-code">{COMPANY.uei}</dd></div>
              <div><dt>CAGE</dt><dd className="fh-code">{COMPANY.cage}</dd></div>
              <div><dt>SWaM</dt><dd className="fh-code">#845700</dd></div>
            </dl>
          </aside>
        </div>
      </header>

      <section id="services" className="fh-section fh-section-dark">
        <div className="fh-container">
          <h2 className="fh-section-title">What We Do</h2>
          <div className="fh-title-bar" />
          <div className="fh-services">
            {SERVICES.map((s) => (
              <article key={s.name} className="fh-service">
                <div className="fh-service-head">
                  <h3 className="fh-service-name">{s.name}</h3>
                  {s.division && <p className="fh-service-division">{s.division}</p>}
                </div>
                <div className="fh-service-body">
                  <p>{s.desc}</p>
                  <a
                    href={s.link.href}
                    className="fh-service-link"
                    {...(s.link.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                  >
                    {s.link.label}
                  </a>
                </div>
                <ul className="fh-card-list">
                  {s.items.map((i) => <li key={i}>{i}</li>)}
                </ul>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section id="government" className="fh-section fh-section-darker">
        <div className="fh-container fh-gov-grid">
          <div>
            <h2 className="fh-section-title">Government Buyers</h2>
            <div className="fh-title-bar" />
            <p className="fh-section-subtitle">
              Everything you need to verify the company. Send a requirement and we will
              reply within one business day.
            </p>
            <div className="fh-hero-actions">
              <a href={`mailto:${COMPANY.email}?subject=Government%20requirement`} className="fh-btn fh-btn-primary">
                Email a Requirement
              </a>
            </div>
          </div>
          <dl className="fh-gov-facts">
            <div><dt>Legal name</dt><dd>{COMPANY.legalName}</dd></div>
            <div><dt>UEI</dt><dd className="fh-code">{COMPANY.uei}</dd></div>
            <div><dt>CAGE</dt><dd className="fh-code">{COMPANY.cage}</dd></div>
            <div>
              <dt>Federal certification</dt>
              <dd>
                {COMPANY.sbaSdvosb}
                <br />
                {COMPANY.sbaVosb}
              </dd>
            </div>
            <div>
              <dt>State certification</dt>
              <dd>
                {COMPANY.swam}
                <br />
                {COMPANY.swamDesignations}
              </dd>
            </div>
            <div><dt>Registrations</dt><dd>SAM.gov and eVA</dd></div>
            <div>
              <dt>NAICS</dt>
              <dd className="fh-code">
                {COMPANY.naicsPrimary} (primary), {COMPANY.naicsOther.join(", ")}
              </dd>
            </div>
            <div><dt>Payment</dt><dd>Government purchase cards accepted</dd></div>
            <div><dt>Drone liability</dt><dd>$1,000,000 each occurrence</dd></div>
          </dl>
        </div>
      </section>

      <section id="about" className="fh-section fh-section-dark">
        <div className="fh-container">
          <h2 className="fh-section-title">About</h2>
          <div className="fh-title-bar" />
          <div className="fh-about-grid">
            <div className="fh-about-text">
              <p>
                Dr. Adam Pierce, a U.S. Army veteran, founded Faith and Harmony LLC and
                owns 100% of it. You deal with the owner from the first call to final delivery.
              </p>
              <p>
                Drone work runs under our Sentinel Aerial Inspections name, using the DJI
                Matrice 4E and Mini 4 Pro. On-site work covers Hampton Roads, Richmond and
                the Outer Banks. Cybersecurity and technology work can be done remotely.
              </p>
              <p>
                We also publish books, including{" "}
                <a href="https://www.amazon.com/dp/B0H9TXP7RM" target="_blank" rel="noopener noreferrer">
                  The Smaller Yes
                </a>{" "}
                and the children's series Come Sit Down.
              </p>
            </div>
            <ul className="fh-credentials" aria-label="Founder credentials">
              <li>CISSP</li>
              <li>CISA</li>
              <li>FAA Part 107 certified remote pilot</li>
              <li>Doctor of Business Administration</li>
              <li>Adjunct professor</li>
            </ul>
          </div>
        </div>
      </section>

      <section id="contact" className="fh-section fh-section-darker fh-section--centered">
        <div className="fh-container">
          <h2 className="fh-section-title">Get in Touch</h2>
          <div className="fh-title-bar" />
          <p className="fh-section-subtitle">
            Tell us what you need and we will reply within one business day. Prefer to talk?
            Call <a href={COMPANY.phoneHref}>{COMPANY.phoneDisplay}</a>.
          </p>
          <RequestQuoteForm allServices />
          <div style={{ textAlign: "center", marginTop: "2rem" }}>
            <Link to="/projects" className="fh-btn fh-btn-outline">View Drone Projects</Link>
          </div>
        </div>
      </section>

      <footer className="fh-footer">
        <div className="fh-container fh-footer-inner">
          <div>
            <div className="fh-footer-brand">{COMPANY.legalName}</div>
            <p className="fh-footer-sub">Chesapeake, Virginia</p>
            <div className="fh-footer-links">
              <Link to="/privacy">Privacy</Link>
              <Link to="/terms">Terms</Link>
            </div>
          </div>
          <div className="fh-footer-right">
            <p><a href={COMPANY.phoneHref}>{COMPANY.phoneDisplay}</a></p>
            <p><a href={`mailto:${COMPANY.email}`}>{COMPANY.email}</a></p>
            <p>&copy; {new Date().getFullYear()} {COMPANY.legalName}</p>
          </div>
        </div>
      </footer>
    </div>
  );
}
