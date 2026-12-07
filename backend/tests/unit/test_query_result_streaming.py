



class Cursor:
    description = [("value", 3, None, None, None, None, True)]

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return None

    async def execute(self, sql):
        self.sql = sql

    async def fetchmany(self, size):
        assert size == 3
        return [(1,), (2,), (3,)]

    async def fetchall(self):
        raise AssertionError("bounded result must not fetch all rows")


class Connection:
    def __init__(self):
        self.cursor_type = None

    def cursor(self, cursor_type):
        self.cursor_type = cursor_type
        return Cursor()
