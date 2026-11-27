/*
Copyright 2020 - 2026, RM de Gruijter (rmdegruijter@gmail.com)

This file is part of com.kia_hyundai

com.kia_hyundai is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.kia_hyundai is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with com.kia_hyundai. If not, see <http://www.gnu.org/licenses/>.
*/

/* eslint-disable max-classes-per-file */

'use strict';

class HyundaiKiaException extends Error {}

class AuthenticationError extends HyundaiKiaException {}
class AuthenticationBlockedError extends AuthenticationError {}
class AuthenticationCertificateError extends AuthenticationError {}
class AuthenticationSigninError extends AuthenticationError {}
class AuthenticationTokenExpiredError extends AuthenticationError {}
class AuthenticationInvalidCredentialsError extends AuthenticationSigninError {}
class AuthenticationRedirectError extends AuthenticationError {}
class AuthenticationTokenExchangeError extends AuthenticationError {}
class AuthenticationCciTokenExchangeError extends AuthenticationTokenExchangeError {}
class AuthenticationCcsTokenExchangeError extends AuthenticationTokenExchangeError {}
class AuthenticationOTPRequired extends AuthenticationError {}
class ConsentRequiredError extends AuthenticationError {}

class APIError extends HyundaiKiaException {}
class DeviceIDError extends APIError {}
class RateLimitingError extends APIError {}
class NoDataFound extends APIError {}
class ServiceTemporaryUnavailable extends APIError {}
class DuplicateRequestError extends APIError {}
class UnsupportedControlError extends APIError {}
class RequestTimeoutError extends APIError {}
class InvalidAPIResponseError extends APIError {}
class SafetyAcknowledgmentError extends APIError {}
class NetworkError extends APIError {}

module.exports = {
  HyundaiKiaException,
  AuthenticationError,
  AuthenticationBlockedError,
  AuthenticationCertificateError,
  AuthenticationSigninError,
  AuthenticationTokenExpiredError,
  AuthenticationInvalidCredentialsError,
  AuthenticationRedirectError,
  AuthenticationTokenExchangeError,
  AuthenticationCciTokenExchangeError,
  AuthenticationCcsTokenExchangeError,
  AuthenticationOTPRequired,
  ConsentRequiredError,
  APIError,
  DeviceIDError,
  RateLimitingError,
  NoDataFound,
  ServiceTemporaryUnavailable,
  DuplicateRequestError,
  UnsupportedControlError,
  RequestTimeoutError,
  InvalidAPIResponseError,
  SafetyAcknowledgmentError,
  NetworkError,
};
