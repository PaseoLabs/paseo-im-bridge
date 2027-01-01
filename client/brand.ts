// Directory installs cannot resolve the manifest PNG on a remote phone.
// Ship the mark with the settings bundle, including its original colors.
export const bridgeIcon = {
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
    <defs>
      <linearGradient id="imBridgeTile" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#004b4b"/>
        <stop offset="100%" stop-color="#0076a8"/>
      </linearGradient>
    </defs>
    <rect width="256" height="256" rx="56" fill="url(#imBridgeTile)"/>
    <path fill="#fff" d="M60 60h136a30 30 0 0 1 30 30v70a30 30 0 0 1-30 30h-22v-4a46 45 0 0 0-92 0v4H62l-23 17q-7 4-5-5l6-21a30 30 0 0 1-10-21V90a30 30 0 0 1 30-30Z"/>
    <g fill="#006370">
      <circle cx="76" cy="111" r="15"/>
      <circle cx="128" cy="111" r="15"/>
      <circle cx="180" cy="111" r="15"/>
    </g>
  </svg>`,
};
