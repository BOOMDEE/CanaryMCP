PRAGMA foreign_keys = ON;

CREATE TABLE device_action_requests_new (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN (
    'screen.read', 'screen.capture', 'screen.tap', 'screen.swipe', 'screen.gesture', 'screen.back', 'screen.home',
    'screen.type', 'sms.read', 'sms.send', 'file.read', 'file.write', 'camera.capture', 'code.run'
  )),
  args_json TEXT CHECK (args_json IS NULL OR json_valid(args_json)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'denied', 'failed', 'expired')),
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, completed_at TEXT, result_consumed_at TEXT
);
INSERT INTO device_action_requests_new SELECT * FROM device_action_requests;
DROP TABLE device_action_requests;
ALTER TABLE device_action_requests_new RENAME TO device_action_requests;
CREATE UNIQUE INDEX idx_action_one_pending_per_device ON device_action_requests(device_id) WHERE status = 'pending';
CREATE INDEX idx_action_device_status_time ON device_action_requests(device_id, status, created_at);
CREATE INDEX idx_action_cleanup ON device_action_requests(status, expires_at, completed_at);

CREATE TABLE IF NOT EXISTS screenshot_assets (
  asset_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL CHECK (mime_type = 'image/jpeg'),
  width INTEGER NOT NULL CHECK (width > 0 AND width <= 4096),
  height INTEGER NOT NULL CHECK (height > 0 AND height <= 4096),
  size INTEGER NOT NULL CHECK (size > 0 AND size <= 1048576),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_screenshot_assets_request ON screenshot_assets(request_id);
CREATE INDEX IF NOT EXISTS idx_screenshot_assets_expiry ON screenshot_assets(expires_at);
CREATE INDEX IF NOT EXISTS idx_screenshot_assets_device_expiry ON screenshot_assets(device_id, expires_at);
