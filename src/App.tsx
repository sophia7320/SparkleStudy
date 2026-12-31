import { VerifyApp } from './VerifyApp';
import { Shell } from './shell/Shell';

const params = new URLSearchParams(window.location.search);
const showVerify =
  params.get('verify') === '1' ||
  import.meta.env.VITE_AUTOCLOSE === '1' ||
  import.meta.env.VITE_POC_AUTORUN === '1';

export default function App() {
  return showVerify ? <VerifyApp /> : <Shell />;
}
