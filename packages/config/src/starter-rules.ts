import type { RulesConfig } from '@tf/domain';

/** Starter configuration from PRD §7 and §15. Seeded into the rules_versions table; tune from there. */
export const STARTER_RULES: RulesConfig = {
  version: 1,
  points: {
    workType: { custom_build: 40, support: 35, testing_integration: 35, staffing: 25, mixed: 20 },
    skills: { main: 15, related: 8, notStated: 7, unknownToCompany: 0 },
    value: { inRange: 15, nearRange: 8, notStated: 7, outside: 0 },
    eligibility: { pass: 15, passRelaxation: 10, unknown: 8, fail: 0 },
    timeLeft: { tenPlus: 10, fiveToNine: 7, twoToFour: 4, underTwo: 1, none: 0 },
    location: { remoteOrPreferred: 5, notStated: 3, onsiteElsewhere: 2 },
  },
  thresholds: {
    instantAlert: 70,
    digest: 50,
    closingSoonHours: 48,
    closingSoonMinPointsBeforeTime: 55,
    autoScoreConfidence: 0.75,
    aiRejectConfidence: 0.9,
    depositFlagPercent: 10,
    guaranteeFlagPercent: 10,
    contractFlagYears: 10,
    maxIndividualAlertsPerHour: 10,
  },
  terms: {
    software: {
      general: ['software development', 'application development', 'software solution', 'custom software', 'software support', 'software maintenance', 'system integrator', 'IT projects', 'IT consultancy'],
      webMobile: ['web portal', 'website development', 'website revamp', 'web application', 'mobile application', 'mobile app', 'content management system'],
      business: ['ERP', 'HRMS', 'payroll software', 'LMS', 'learning management', 'MIS', 'CRM', 'hospital management system', 'inventory management system', 'document management system', 'workflow automation', 'e-office', 'billing software'],
      government: ['e-governance', 'citizen portal', 'grievance portal', 'online examination', 'admission portal', 'licensing system', 'scheme portal', 'dashboard'],
      dataAi: ['data analytics', 'business intelligence', 'data warehouse', 'artificial intelligence', 'machine learning', 'chatbot', 'GIS application', 'API integration', 'data migration'],
      staffing: ['hiring of developers', 'software professionals', 'application support', 'application development and maintenance'],
    },
    hardware: ['UPS', 'battery', 'desktop', 'laptop', 'printer', 'toner', 'server supply', 'switch', 'router', 'CCTV', 'cabling', 'biometric device', 'projector', 'autoclave'],
    resale: ['antivirus', 'licence renewal', 'subscription renewal', 'office suite', 'operating system licence'],
    otherServices: ['data entry', 'scanning', 'printing', 'photocopy', 'manpower', 'housekeeping', 'security guard', 'social media', 'event management', 'warehousing'],
    // Not in the PRD's starter list (§15), added after state portals: most of their listings are works
    // and goods. Tune with the labelled set like every other term.
    worksAndGoods: [
      'construction of', 'civil work', 'civil works', 'road', 'bridge', 'drainage', 'building repair', 'repair of building', 'painting work',
      'plumbing', 'electrical work', 'electrical works', 'medicines', 'drugs', 'chemicals', 'furniture', 'hiring of vehicle', 'vehicle hiring', 'catering', 'lift', 'elevator',
    ],
    genericTitles: ['Custom Bid for Services', 'Custom Bid for Products', 'BOQ Bid'],
    softwareContext: ['software', 'application', 'applications', 'portal', 'website', 'web site', 'ERP', 'module', 'modules', 'database', 'mobile app', 'information system', 'management system', 'e-governance', 'MIS', 'HRMS', 'LMS', 'online system'],
  },
  scope: {
    custom_build: ['design and development', 'develop', 'development', 'web portal', 'web application', 'mobile app', 'mobile application', 'source code', 'user acceptance testing', 'go-live', 'modules', 'dashboard', 'ERP', 'MIS', 'HRMS', 'LMS', 'workflow', 'e-governance', 'API', 'database design'],
    support: ['annual maintenance', 'maintenance and support', 'enhancement', 'existing application', 'bug fixes', 'change requests', 'AMC', 'operation and maintenance', 'upgrade'],
    testing_integration: ['software testing', 'test cases', 'performance testing', 'security testing', 'integration with', 'data migration', 'API integration', 'interoperability'],
    staffing: ['deployment of resources', 'man-month', 'man month', 'resource deployment', 'onsite developers', 'software professionals', 'developers on contract', 'full stack developer', 'manpower for application', 'resource person'],
    hardware: ['supply of hardware', 'installation of cctv', 'ups', 'batteries', 'servers', 'networking equipment', 'cabling', 'desktops', 'laptops', 'printers', 'racks', 'biometric devices', 'kva'],
    licence_resale: ['licence renewal', 'subscription', 'antivirus', 'perpetual licence', 'oem licence', 'license keys'],
    other_services: ['scanning of', 'data entry', 'record room', 'physical files', 'indexing of files', 'printing', 'warehousing', 'housekeeping', 'social media handling', 'manpower supply', 'pages scanned'],
  },
  technologies: ['java', 'spring', '.net', 'python', 'django', 'php', 'laravel', 'node', 'react', 'angular', 'flutter', 'android', 'ios', 'postgresql', 'mysql', 'oracle', 'sap', 'odoo', 'aws', 'azure', 'kubernetes', 'docker', 'power bi', 'tableau', 'gis', 'arcgis', 'qgis', 'machine learning', 'cobol', 'mainframe', 'salesforce'],
};
