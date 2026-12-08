import importlib.util
import pathlib
import plistlib
import socket
import unittest

SPEC = importlib.util.spec_from_file_location("launcher", pathlib.Path(__file__).parents[1] / "scripts" / "launcher.py")
launcher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(launcher)


class LauncherTests(unittest.TestCase):
    def test_busy_port_is_rejected_without_touching_listener(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            with self.assertRaises(RuntimeError):
                launcher.check_port(listener.getsockname()[1])
            with socket.create_connection(listener.getsockname(), timeout=1):
                pass

    def test_free_port_is_accepted(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        launcher.check_port(port)

    def test_plist_preserves_spaces_and_xml_characters_as_single_arguments(self):
        root = pathlib.Path('/Users/test/Music & Apps/Turkify')
        config = plistlib.loads(launcher.job_plist(root, '/opt/homebrew/bin/node', '/safe/bin', 'test-instance', 'local.turkify.test'))
        self.assertEqual(config['ProgramArguments'], ['/opt/homebrew/bin/node', str(root / 'app/node_modules/next/dist/bin/next'), 'start', '--hostname', '127.0.0.1', '--port', '3401'])
        self.assertEqual(config['WorkingDirectory'], str(root / 'app'))
        self.assertFalse(config['KeepAlive'])
        self.assertEqual(config['StandardOutPath'], '/dev/null')
        self.assertEqual(config['StandardErrorPath'], '/dev/null')
        self.assertEqual(config['EnvironmentVariables']['TURKIFY_INSTANCE'], 'test-instance')
        self.assertEqual(config['EnvironmentVariables']['TURKIFY_PYTHON'], str(root / '.venv/bin/python3'))

    def test_lan_readiness_probe_carries_pairing_cookie(self):
        request = launcher.api_request('/api/server', 'lan-secret')
        self.assertEqual(request.get_header('Cookie'), 'turkify_lan=lan-secret')


if __name__ == '__main__':
    unittest.main()
