"""Auth-specific exceptions."""

from app.core.exceptions import LakeSpaceException
from app.modules.auth.passwords import PASSWORD_RULE


class InvalidCredentialsError(LakeSpaceException):
    def __init__(self, message: str = "Invalid username or password"):
        super().__init__(message, status_code=401)


class SignInUnavailableError(LakeSpaceException):
    """The data engine that checks passwords did not answer: not a wrong password."""

    def __init__(self, message: str = (
        "Sign-in is unavailable because the data engine is not responding. "
        "Try again in a moment."
    )):
        super().__init__(message, status_code=503)


class SetupAlreadyCompleteError(LakeSpaceException):
    def __init__(self, message: str = "Setup already completed"):
        super().__init__(message, status_code=400)


class PasswordMismatchError(LakeSpaceException):
    def __init__(self, message: str = "Passwords do not match"):
        super().__init__(message, status_code=400)


class WeakPasswordError(LakeSpaceException):
    def __init__(self, message: str = PASSWORD_RULE):
        super().__init__(message, status_code=400)


class DefaultPasswordError(LakeSpaceException):
    def __init__(self, message: str = "Default password must be changed"):
        super().__init__(message, status_code=403)
