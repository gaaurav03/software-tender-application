import { describe, expect, it } from 'vitest';
import { STARTER_RULES as R } from '../../config/src/starter-rules';
import { STARTER_GLOSSARY_HI as G } from '../../config/src/glossary';
import { classifyTitle } from './classify';
import { glossaryTranslate, hasIndicScript } from './translate';

describe('EC-12 regional-language titles', () => {
  it('EC-12 leaves English titles alone', () => {
    expect(hasIndicScript('Development of Web Portal')).toBe(false);
    expect(glossaryTranslate('Development of Web Portal', G)).toBeNull();
  });

  it('EC-12 prefers the English the portal already put in brackets', () => {
    const t = glossaryTranslate('वेब पोर्टल का विकास एवं रखरखाव (Development and Maintenance of Web Portal)', G)!;
    expect(t).toEqual({ text: 'Development and Maintenance of Web Portal', complete: true, untranslated: [] });
  });

  it('EC-12 translates a Hindi-only software title with the glossary', () => {
    const t = glossaryTranslate('सॉफ्टवेयर विकास एवं अनुरक्षण सेवाएं', G)!;
    expect(t.text).toBe('software development and maintenance services');
    expect(t.complete).toBe(true);
  });

  it('EC-12 matches on the original plus the English rendering', () => {
    const original = 'नगर निगम के लिए मोबाइल ऐप एवं डैशबोर्ड का विकास';
    const t = glossaryTranslate(original, G)!;
    const r = classifyTitle(`${original} ${t.text}`, R);
    expect(r.outcome).not.toBe('reject');
    expect(r.softwareTerms).toEqual(expect.arrayContaining(['mobile app', 'dashboard']));
  });

  it('EC-12 a Hindi hardware title is still rejected by the title rules', () => {
    const original = 'यूपीएस बैटरी की आपूर्ति';
    const t = glossaryTranslate(original, G)!;
    expect(t.text).toBe('UPS battery supply');
    expect(classifyTitle(`${original} ${t.text}`, R).outcome).toBe('reject');
  });

  it('EC-12 marks unknown words instead of pretending the translation is complete', () => {
    const t = glossaryTranslate('पंचायत पोर्टल का विकास', G)!;
    expect(t.complete).toBe(false);
    expect(t.untranslated).toEqual(['पंचायत']);
    expect(t.text).toContain('portal development');
  });

  it('EC-12 never matches a glossary word inside a longer word', () => {
    // "का" is a connector; it must not be stripped from inside "कागज".
    const t = glossaryTranslate('कागज आपूर्ति', G)!;
    expect(t.untranslated).toContain('कागज');
  });
});
