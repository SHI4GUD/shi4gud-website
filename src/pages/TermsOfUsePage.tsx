import React from 'react';

interface TermsSection {
  heading?: string;
  paragraphs: string[];
}

const sections: TermsSection[] = [
  {
    paragraphs: [
      'Welcome to the SHI4GUD platform. By accessing or using our applications, website, or services (collectively, the “Platform”), you acknowledge that you have read, understood, and agree to be bound by these Terms of Use. We encourage you to review them carefully.',
      'We strongly recommend that you do your own research and consult with qualified financial and legal advisors before purchasing, staking, donating, or interacting with any tokens or applications.',
      'Cryptocurrency and blockchain applications carry significant risks, including the potential for complete and permanent loss of funds due to market volatility, technical issues, bugs, or other factors. By using the SHI4GUD Platform, you acknowledge that you are participating voluntarily and entirely at your own risk.',
      'The SHI4GUD team makes no representations or guarantees regarding the performance, functionality, security, or availability of our applications. We do not promise or imply any financial returns, and we do not recommend buying, selling, staking, or holding any cryptocurrency, including Shina Inu or Shiba Inu.',
    ],
  },
  {
    heading: 'Eligibility & Compliance with Laws',
    paragraphs: [
      'You may only use the Platform if you can form a binding contract and are in compliance with all applicable laws, rules, and regulations in your jurisdiction. You must be at least 18 years old (or the age of majority where you reside).',
      'It is your sole responsibility to ensure that your use of the Platform complies with all local, state, national, and international laws. You use the Platform at your own volition and are entirely responsible for such compliance.',
    ],
  },
  {
    heading: 'Prohibited Participants',
    paragraphs: [
      'Participation is not open to individuals or entities residing in or located in countries or territories subject to comprehensive sanctions (as designated by the U.S. Treasury’s OFAC or equivalent authorities), or to wallets flagged for involvement in illicit or prohibited activities. The SHI4GUD team reserves the right to restrict or block access in line with applicable regulations.',
    ],
  },
  {
    heading: 'No Professional Advice',
    paragraphs: [
      'Nothing on the Platform constitutes financial, investment, legal, or tax advice. All information is provided for entertainment and educational purposes only.',
    ],
  },
  {
    heading: 'Assumption of Risk',
    paragraphs: [
      'You assume all risks associated with using the Platform, including but not limited to: loss of funds, smart contract failures, bugs, hacks, market volatility, regulatory changes, and inability to access or recover assets.',
      'The Platform provides access to on-chain smart contracts known as Burn Banks. These contracts exist directly on the blockchain and contain immutable code that cannot be changed or upgraded once deployed. You understand and accept that interactions with these smart contracts are irreversible and carry all the inherent risks of decentralized blockchain technology.',
      'The Platform is provided “as is” and “as available” without any warranties of any kind.',
    ],
  },
  {
    heading: 'No Liability',
    paragraphs: [
      'To the fullest extent permitted by law, the SHI4GUD team and its contributors are not liable for any direct, indirect, incidental, special, consequential, or punitive damages arising from your use of the Platform, including loss of funds, taxes, or any other consequences.',
      'By using our applications, you agree that the SHI4GUD team bears no legal or financial responsibility for any losses or issues, including those resulting from bugs, errors, misuse, or third-party actions. There is no guarantee that funds can be recovered if lost for any reason. Furthermore, you acknowledge that any donations made are irrevocable.',
    ],
  },
  {
    heading: 'Indemnification',
    paragraphs: [
      'You agree to defend, indemnify, and hold harmless the SHI4GUD team and its contributors from any claims, damages, losses, liabilities, and expenses (including legal fees) arising from your use of the Platform, violation of these terms, or violation of any applicable laws.',
    ],
  },
  {
    heading: 'Termination',
    paragraphs: [
      'We reserve the right to suspend or terminate your access to the Platform at any time, with or without notice, for any reason or no reason.',
    ],
  },
  {
    heading: 'Modifications to Terms',
    paragraphs: [
      'The SHI4GUD team reserves the right to update or modify these terms at any time. Continued use of the Platform after changes constitutes acceptance of the new terms.',
    ],
  },
  {
    heading: 'Governing Law & Compliance',
    paragraphs: [
      'It is your responsibility to ensure that your use of our applications complies with all applicable laws and regulations in the jurisdiction where you reside. You are solely responsible for following the laws of your place of residence.',
    ],
  },
];

const TermsOfUsePage: React.FC = () => {
  return (
    <div className="py-[60px] md:py-[100px]">
      <div className="max-w-[1000px] mx-auto px-5">
        <h1 className="text-center font-extrabold mb-12 bg-gradient-to-r from-[#ff6b6b] via-[#ffd93d] to-[#6bcf7f] bg-clip-text text-transparent text-[3rem] md:text-6xl leading-tight">
          Disclaimer &amp; Terms of Use
        </h1>
        <div className="bg-white/5 rounded-[20px] p-5 md:p-10 border border-white/10">
          {sections.map((section, index) => (
            <div key={section.heading ?? `intro-${index}`} className="[&:not(:last-child)]:mb-10">
              {section.heading && (
                <h2 className="text-2xl md:text-3xl lg:text-4xl font-bold mb-6 bg-gradient-to-r from-[#FFD700] via-[#98FB98] to-[#90EE90] bg-clip-text text-transparent">
                  {section.heading}
                </h2>
              )}
              <div className="space-y-4 text-white/80 leading-relaxed">
                {section.paragraphs.map((paragraph, paragraphIndex) => (
                  <p key={paragraphIndex}>{paragraph}</p>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export default TermsOfUsePage;
