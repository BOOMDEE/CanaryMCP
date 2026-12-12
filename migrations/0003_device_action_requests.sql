PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS device_action_requests (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN (
    'screen.read', 'screen.tap', 'screen.swipe', 'screen.back', 'screen.home',
    'screen.type', 'sms.read', 'sms.send'
  )),
  args_json TEXT CHECK (args_json IS NULL OR json_valid(args_json)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'denied', 'failed', 'expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  result_consumed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_action_one_pending_per_device
  ON device_action_requests(device_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_action_device_status_time
  ON device_action_requests(device_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_action_cleanup
  ON device_action_requests(status, expires_at, completed_at);
