/**
 * Starter Hindi → English glossary for tender titles and buyers (EC-12). Used only when no AI key is
 * set; with one, the AI translates and this list is the fallback. Tune it from real listings, like the
 * search terms. An empty value drops a connector word.
 */
export const STARTER_GLOSSARY_HI: Record<string, string> = {
  // software work
  'सॉफ्टवेयर': 'software', 'सॉफ़्टवेयर': 'software', 'विकास': 'development', 'अनुरक्षण': 'maintenance', 'रखरखाव': 'maintenance',
  'वेब पोर्टल': 'web portal', 'पोर्टल': 'portal', 'वेबसाइट': 'website', 'वेब साइट': 'website',
  'मोबाइल ऐप': 'mobile app', 'मोबाइल एप': 'mobile app', 'मोबाइल एप्लिकेशन': 'mobile application', 'एप्लिकेशन': 'application', 'अनुप्रयोग': 'application',
  'प्रबंधन सूचना प्रणाली': 'management information system', 'प्रणाली': 'system', 'प्रबंधन': 'management',
  'ई-गवर्नेंस': 'e-governance', 'ई-ऑफिस': 'e-office', 'डैशबोर्ड': 'dashboard', 'डेटा विश्लेषण': 'data analytics', 'विश्लेषण': 'analytics',
  'कृत्रिम बुद्धिमत्ता': 'artificial intelligence', 'चैटबॉट': 'chatbot', 'एकीकरण': 'integration', 'परीक्षण': 'testing', 'उन्नयन': 'upgrade',
  'डिजाइन': 'design', 'डिज़ाइन': 'design', 'क्लाउड': 'cloud', 'होस्टिंग': 'hosting', 'जीआईएस': 'GIS', 'ऑनलाइन': 'online',
  'नागरिक': 'citizen', 'शिकायत': 'grievance', 'परीक्षा': 'examination', 'प्रवेश': 'admission', 'वेतन': 'payroll', 'मानव संसाधन': 'human resources',
  'डेवलपर': 'developers', 'कर्मचारी': 'staff', 'अनुबंध': 'contract',
  // hardware, resale and other services (so rejections work on Hindi titles too)
  'यूपीएस': 'UPS', 'बैटरी': 'battery', 'कंप्यूटर': 'computer', 'डेस्कटॉप': 'desktop', 'लैपटॉप': 'laptop', 'प्रिंटर': 'printer',
  'सीसीटीवी': 'CCTV', 'कैमरा': 'camera', 'सर्वर': 'server', 'नेटवर्क': 'network', 'केबलिंग': 'cabling', 'उपकरण': 'equipment',
  'एंटीवायरस': 'antivirus', 'लाइसेंस नवीनीकरण': 'licence renewal', 'लाइसेंस': 'licence', 'नवीनीकरण': 'renewal',
  'डेटा एंट्री': 'data entry', 'डाटा एंट्री': 'data entry', 'स्कैनिंग': 'scanning', 'डिजिटलीकरण': 'digitisation', 'मुद्रण': 'printing', 'छपाई': 'printing',
  'जनशक्ति': 'manpower', 'सफाई': 'housekeeping', 'सुरक्षा गार्ड': 'security guard', 'सुरक्षा': 'security', 'गोदाम': 'warehousing', 'भंडारण': 'warehousing',
  'प्रशिक्षण': 'training', 'स्थापना': 'installation', 'आपूर्ति': 'supply', 'खरीद': 'procurement', 'क्रय': 'procurement',
  // buyers and common words
  'निविदा': 'tender', 'बोली': 'bid', 'विभाग': 'department', 'मंत्रालय': 'ministry', 'नगर निगम': 'municipal corporation', 'विश्वविद्यालय': 'university',
  'पुलिस': 'police', 'अस्पताल': 'hospital', 'स्वास्थ्य': 'health', 'शिक्षा': 'education', 'सेवाएं': 'services', 'सेवाएँ': 'services', 'सेवा': 'services',
  'के लिए': 'for', 'हेतु': 'for', 'एवं': 'and', 'और': 'and', 'तथा': 'and', 'में': 'in', 'द्वारा': 'by',
  'का': '', 'की': '', 'के': '', 'को': '',
};
