import React from 'react';
import { Link } from 'react-router-dom';
import Socials from '../common/Socials';

const Footer: React.FC = () => {
  const currentYear = new Date().getFullYear();

  return (
    <footer className="pt-8 pb-4 text-center border-t border-white/10 opacity-70">
      <div className="max-w-[1200px] mx-auto px-5">
        <Socials />
        <div className="flex justify-center mt-6 mb-4">
          <Link
            to="/terms-of-use"
            className="text-sm font-medium text-[#ff6b6b] transition-colors duration-300 hover:text-[#ff8e53]"
          >
            Disclaimer &amp; Terms of Use
          </Link>
        </div>
        <div className="flex justify-center mb-4">
          <img
            src="/assets/logos/shi4gud-white.svg"
            alt="SHI4GUD Logo"
            width={160}
            height="auto"
            className="opacity-90 hover:opacity-100 transition-opacity"
          />
        </div>
        <p>&copy; {currentYear} SHI4GUD. All Rights Reserved.</p>
      </div>
    </footer>
  );
};

export default Footer;