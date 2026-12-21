//SPDX-License-Identifier: MIT
pragma solidity ~0.8.26;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

import {IWebDomains} from "./IWebDomains.sol";
import {SimplexPriceOracle} from "./SimplexPriceOracle.sol";

contract WebDomains is IWebDomains, Initializable, Ownable2StepUpgradeable {
    uint64 public constant MIN_PERIOD = 5 minutes;
    uint64 public constant MAX_PERIOD = 14 days;
    uint64 public constant MIN_DNS_WAIT = 1 days;
    uint64 public constant CONFIRMATION_VALIDITY = 3 days;
    uint64 public constant CONFIRMATION_MAX_AGE = 1 hours;
    uint64 public constant GRACE_PERIOD = 90 days;
    uint8 public constant MAX_YEARS = 3;
    uint256 public constant MAX_SUBDOMAINS = 5;
    uint256 public constant MAX_LINKS = 16;
    uint64 private constant YEAR = 365 days;
    uint256 private constant ATTO_PER_CENT = 10 ** 16;

    bytes32 private constant _EIP712_DOMAIN_TYPEHASH =
        keccak256(
            "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
        );
    bytes32 private constant _EIP712_NAME = keccak256("WebDomains");
    bytes32 private constant _EIP712_VERSION = keccak256("1");
    bytes32 public constant CONFIRMATION_TYPEHASH =
        keccak256("Confirmation(string domain,bytes32 token,uint64 checkedAt)");
    bytes32 public constant RELAY_TYPEHASH =
        keccak256(
            "Relay(address signer,bytes data,uint256 nonce,uint256 deadline)"
        );

    bytes32 private constant _SIMPLEX = keccak256("simplex");
    bytes32 private constant _TESTING = keccak256("testing");

    struct Core {
        address owner;
        bytes32 token;
        uint64 period;
        uint64 paidUntil;
        uint32 linksVersion;
        uint64[2] withdrawnAt;
    }

    struct Payment {
        address payer;
        uint256 amount;
        uint256 credits;
        uint8 numYears;
    }

    struct Record {
        string domain;
        Core core;
        Change pending;
        Payment payment;
        address offeredTo;
        string[] subdomainLabels;
    }

    mapping(bytes32 => Record) private _records;
    bytes32[] private _nodes;
    mapping(bytes32 => mapping(uint32 => mapping(string => string)))
        private _texts;
    mapping(bytes32 => bytes32) private _parentOf;
    mapping(bytes32 => uint32) private _subdomainVersion;
    uint32 private _lastVersion;
    address[2] private _oracles;
    uint64[2] private _confirmedAt;
    SimplexPriceOracle public priceOracle;
    address public beneficiary;
    mapping(address => uint256) public registrarCredits;
    mapping(address => uint256) public nonces;
    mapping(address => uint256) public refunds;
    uint256 private _reserved;
    address private _relaySigner;
    address private _relayCaller;
    uint256[40] private __gap;

    constructor() {
        _disableInitializers();
    }

    function initialize(
        address owner_,
        address beneficiary_,
        SimplexPriceOracle priceOracle_,
        address[2] calldata oracles_
    ) external initializer {
        __Ownable2Step_init();
        _transferOwnership(owner_);
        beneficiary = beneficiary_;
        priceOracle = priceOracle_;
        _oracles = oracles_;
    }

    modifier onlyBeneficiary() {
        if (msg.sender != beneficiary) revert NotBeneficiary();
        _;
    }

    function register(
        string calldata domain,
        bytes32 random,
        uint64 period,
        Text[] calldata links,
        uint8 numYears,
        Confirmation[2] calldata confirmations
    ) external payable {
        bytes32 node = nodeOf(domain);
        Record storage r = _settle(node);
        State s = _state(r.core, r.pending);
        if (s != State.Unregistered) revert WrongState(s);
        _checkPeriod(period);
        address account = _actor();
        bytes32 token = tokenOf(domain, account, random);
        _checkConfirmations(domain, token, confirmations);
        if (bytes(r.domain).length == 0) {
            r.domain = domain;
            _nodes.push(node);
        }
        uint32 version = _stageLinks(node, links);
        _escrow(r, numYears);
        _request(
            node,
            r,
            Change({
                kind: ChangeKind.Register,
                requestedAt: uint64(block.timestamp),
                effectiveAt: uint64(block.timestamp) + MIN_DNS_WAIT,
                account: account,
                token: token,
                period: period,
                linksVersion: version,
                label: ""
            })
        );
        _refundExcess(r.payment.amount);
    }

    function takeover(
        string calldata domain,
        bytes32 random,
        Text[] calldata links,
        uint8 numYears,
        Confirmation[2] calldata confirmations
    ) external payable {
        bytes32 node = nodeOf(domain);
        Record storage r = _settle(node);
        State s = _state(r.core, r.pending);
        if (s != State.Verified && s != State.Unverified && s != State.Expired)
            revert WrongState(s);
        if (r.pending.kind == ChangeKind.Takeover)
            revert ChangePending(ChangeKind.Takeover);
        address account = _actor();
        bytes32 token = tokenOf(domain, account, random);
        _checkConfirmations(domain, token, confirmations);
        uint32 version = _stageLinks(node, links);
        _escrow(r, numYears);
        uint64 period = r.core.period;
        if (r.pending.kind != ChangeKind.None)
            emit ChangeDropped(node, r.pending.kind);
        _request(
            node,
            r,
            Change({
                kind: ChangeKind.Takeover,
                requestedAt: uint64(block.timestamp),
                effectiveAt: uint64(block.timestamp) +
                    (period > MIN_DNS_WAIT ? period : MIN_DNS_WAIT),
                account: account,
                token: token,
                period: period,
                linksVersion: version,
                label: ""
            })
        );
        _refundExcess(r.payment.amount);
    }

    function setLinks(bytes32 node, Text[] calldata links) external {
        Record storage r = _ownedRecord(node);
        _requestOwnerChange(
            node,
            r,
            ChangeKind.SetLinks,
            address(0),
            r.core.period,
            _stageLinks(node, links),
            ""
        );
    }

    function setSubdomain(
        bytes32 node,
        string calldata label,
        Text[] calldata links
    ) external {
        Record storage r = _ownedRecord(node);
        bytes32 subnode = _subnode(node, label);
        if (
            _subdomainVersion[subnode] == 0 &&
            r.subdomainLabels.length >= MAX_SUBDOMAINS
        ) revert TooManySubdomains();
        _parentOf[subnode] = node;
        _requestOwnerChange(
            node,
            r,
            ChangeKind.SetSubdomain,
            address(0),
            r.core.period,
            _stageLinks(subnode, links),
            label
        );
    }

    function removeSubdomain(bytes32 node, string calldata label) external {
        Record storage r = _ownedRecord(node);
        if (_subdomainVersion[_subnode(node, label)] == 0)
            revert UnknownSubdomain();
        _requestOwnerChange(
            node,
            r,
            ChangeKind.RemoveSubdomain,
            address(0),
            r.core.period,
            0,
            label
        );
    }

    function setPeriod(bytes32 node, uint64 period) external {
        Record storage r = _ownedRecord(node);
        _checkPeriod(period);
        _requestOwnerChange(
            node,
            r,
            ChangeKind.SetPeriod,
            address(0),
            period,
            0,
            ""
        );
    }

    function offer(bytes32 node, address to) external {
        Record storage r = _ownedRecord(node);
        r.offeredTo = to;
        emit Offered(node, to);
    }

    function claim(bytes32 node) external {
        Record storage r = _settle(node);
        address account = _actor();
        if (account != r.offeredTo || account == address(0))
            revert NotOffered();
        _requireRegistered(r);
        if (r.pending.kind != ChangeKind.None)
            revert ChangePending(r.pending.kind);
        _requestOwnerChange(
            node,
            r,
            ChangeKind.Transfer,
            account,
            r.core.period,
            0,
            ""
        );
    }

    function cancel(bytes32 node) external {
        Record storage r = _settle(node);
        if (r.core.owner != _actor()) revert NotOwner();
        ChangeKind kind = r.pending.kind;
        if (
            kind == ChangeKind.None ||
            kind == ChangeKind.Register ||
            kind == ChangeKind.Takeover
        ) revert NothingToCancel();
        delete r.pending;
        emit ChangeCancelled(node, kind);
    }

    function renew(bytes32 node, uint8 numYears) external payable {
        Record storage r = _settle(node);
        State s = _state(r.core, r.pending);
        if (s != State.Verified && s != State.Unverified && s != State.Expired)
            revert WrongState(s);
        uint64 paidUntil = r.core.paidUntil + uint64(numYears) * YEAR;
        if (paidUntil > block.timestamp + uint64(MAX_YEARS) * YEAR)
            revert TermTooLong(paidUntil);
        Payment memory payment = _pay(numYears);
        r.core.paidUntil = paidUntil;
        emit Renewed(node, paidUntil);
        _refundExcess(payment.amount);
    }

    function claimRefund() external {
        uint256 amount = refunds[msg.sender];
        if (amount == 0) revert NothingToRefund();
        refunds[msg.sender] = 0;
        _reserved -= amount;
        _send(msg.sender, amount);
        emit RefundClaimed(msg.sender, amount);
    }

    function reconfirm(
        bytes32 node,
        Confirmation[2] calldata confirmations
    ) external {
        Record storage r = _settle(node);
        _requireRegistered(r);
        _checkConfirmations(r.domain, r.core.token, confirmations);
        for (uint8 i; i < 2; ++i) {
            if (confirmations[i].checkedAt <= r.core.withdrawnAt[i])
                revert InvalidConfirmation(i);
        }
        delete r.core.withdrawnAt;
        emit Reconfirmed(node);
    }

    function relay(
        address signer,
        bytes calldata data,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature
    ) external payable {
        if (_relaySigner != address(0)) revert RelayFailed();
        if (block.timestamp > deadline) revert SignatureExpired();
        if (nonce != nonces[signer]) revert InvalidNonce();
        bytes32 digest = _hashTyped(
            keccak256(
                abi.encode(
                    RELAY_TYPEHASH,
                    signer,
                    keccak256(data),
                    nonce,
                    deadline
                )
            )
        );
        if (!SignatureChecker.isValidSignatureNow(signer, digest, signature))
            revert InvalidSignature();
        nonces[signer] = nonce + 1;
        _relaySigner = signer;
        _relayCaller = msg.sender;
        (bool ok, bytes memory result) = address(this).call{value: msg.value}(
            data
        );
        _relaySigner = address(0);
        _relayCaller = address(0);
        if (!ok) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
    }

    function confirmAll() external {
        uint8 i = _oracleIndex(msg.sender);
        _confirmedAt[i] = uint64(block.timestamp);
        emit OracleConfirmed(i, uint64(block.timestamp));
    }

    function withdraw(bytes32 node, bytes32 token) external {
        uint8 i = _oracleIndex(msg.sender);
        Record storage r = _settle(node);
        if (r.core.owner != address(0) && token == r.core.token)
            r.core.withdrawnAt[i] = uint64(block.timestamp);
        ChangeKind kind = r.pending.kind;
        if (
            (kind == ChangeKind.Register || kind == ChangeKind.Takeover) &&
            token == r.pending.token
        ) _drop(node, r);
        emit OracleWithdrew(node, i, token);
    }

    function setOracles(address[2] calldata signers) external onlyOwner {
        _oracles = signers;
        emit OraclesSet(signers);
    }

    function setPriceOracle(address priceOracle_) external onlyOwner {
        priceOracle = SimplexPriceOracle(priceOracle_);
        emit PriceOracleSet(priceOracle_);
    }

    function setBeneficiary(address beneficiary_) external onlyOwner {
        beneficiary = beneficiary_;
        emit BeneficiarySet(beneficiary_);
    }

    function setRegistrarCredits(
        address registrar,
        uint32 credits
    ) external onlyBeneficiary {
        registrarCredits[registrar] = credits;
        emit RegistrarCreditsSet(registrar, credits);
    }

    function withdrawFunds(uint256 amount) external onlyBeneficiary {
        uint256 available = address(this).balance - _reserved;
        if (amount > available) revert InsufficientFunds(amount, available);
        _send(beneficiary, amount);
        emit FundsWithdrawn(beneficiary, amount);
    }

    function text(
        bytes32 node,
        string calldata key
    ) external view returns (string memory) {
        bytes32 parent = _parentOf[node];
        bytes32 domainNode = parent == bytes32(0) ? node : parent;
        Record storage r = _records[domainNode];
        (Core memory c, Change memory p) = _effective(r);
        if (_state(c, p) != State.Verified) return "";
        if (parent == bytes32(0)) return _texts[node][c.linksVersion][key];
        uint32 version = _effectiveSubdomainVersion(r, node);
        return version == 0 ? "" : _texts[node][version][key];
    }

    function info(bytes32 node) external view returns (DomainInfo memory) {
        Record storage r = _records[node];
        (Core memory c, Change memory p) = _effective(r);
        return
            DomainInfo({
                domain: r.domain,
                state: _state(c, p),
                owner: c.owner,
                token: c.token,
                period: c.period,
                paidUntil: c.paidUntil,
                pending: p
            });
    }

    function domainCount() external view returns (uint256) {
        return _nodes.length;
    }

    function domainAt(
        uint256 index
    )
        external
        view
        returns (
            bytes32 node,
            string memory domain,
            bytes32 token,
            bytes32 pendingToken,
            uint64[2] memory withdrawnAt
        )
    {
        node = _nodes[index];
        Record storage r = _records[node];
        (Core memory c, Change memory p) = _effective(r);
        domain = r.domain;
        State s = _state(c, p);
        if (s != State.Unregistered && s != State.Pending) {
            token = c.token;
            withdrawnAt = c.withdrawnAt;
        }
        if (p.kind == ChangeKind.Register || p.kind == ChangeKind.Takeover)
            pendingToken = p.token;
    }

    function subdomains(
        bytes32 node
    ) external view returns (string[] memory labels) {
        Record storage r = _records[node];
        labels = r.subdomainLabels;
        Change memory p = r.pending;
        if (!_due(p)) return labels;
        if (p.kind == ChangeKind.Register || p.kind == ChangeKind.Takeover)
            return new string[](0);
        if (
            p.kind == ChangeKind.SetSubdomain &&
            _subdomainVersion[_subnode(node, p.label)] == 0
        ) return _withLabel(labels, p.label);
        if (p.kind == ChangeKind.RemoveSubdomain)
            return _withoutLabel(labels, p.label);
    }

    function settle(bytes32 node) external {
        _settle(node);
    }

    function tokenOf(
        string calldata domain,
        address owner_,
        bytes32 random
    ) public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    block.chainid,
                    address(this),
                    keccak256(bytes(domain)),
                    owner_,
                    random
                )
            );
    }

    function nodeOf(string calldata domain) public pure returns (bytes32) {
        bytes memory b = bytes(domain);
        if (b.length > 253) revert InvalidDomain();
        bytes32 node;
        uint256 end = b.length;
        uint256 dots;
        for (uint256 i = b.length; i > 0; --i) {
            if (b[i - 1] != ".") continue;
            bytes32 labelHash = _labelHash(b, i, end);
            if (dots == 0 && (labelHash == _SIMPLEX || labelHash == _TESTING))
                revert InvalidDomain();
            node = keccak256(abi.encodePacked(node, labelHash));
            end = i - 1;
            ++dots;
        }
        if (dots == 0) revert InvalidDomain();
        return keccak256(abi.encodePacked(node, _labelHash(b, 0, end)));
    }

    function price(uint8 numYears) public view returns (uint256) {
        SimplexPriceOracle oracle = priceOracle;
        int256 answer = oracle.usdOracle().latestAnswer();
        if (answer <= 0) revert SimplexPriceOracle.InvalidPriceFeed(answer);
        return
            (oracle.basePriceCentsPerYear() *
                numYears *
                ATTO_PER_CENT *
                oracle.usdOracleScale()) / uint256(answer);
    }

    function confirmationDigest(
        string memory domain,
        bytes32 token,
        uint64 checkedAt
    ) public view returns (bytes32) {
        return
            _hashTyped(
                keccak256(
                    abi.encode(
                        CONFIRMATION_TYPEHASH,
                        keccak256(bytes(domain)),
                        token,
                        checkedAt
                    )
                )
            );
    }

    function oracles() external view returns (address[2] memory) {
        return _oracles;
    }

    function confirmedAt() external view returns (uint64[2] memory) {
        return _confirmedAt;
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    _EIP712_DOMAIN_TYPEHASH,
                    _EIP712_NAME,
                    _EIP712_VERSION,
                    block.chainid,
                    address(this)
                )
            );
    }

    function _settle(bytes32 node) private returns (Record storage r) {
        r = _records[node];
        if (_due(r.pending)) _apply(node, r);
    }

    function _apply(bytes32 node, Record storage r) private {
        Change memory p = r.pending;
        r.core = _applied(r.core, p, r.payment.numYears);
        if (p.kind == ChangeKind.Register || p.kind == ChangeKind.Takeover) {
            _clearSubdomains(r, node);
            r.offeredTo = address(0);
            _reserved -= r.payment.amount;
            delete r.payment;
        } else if (p.kind == ChangeKind.SetSubdomain) {
            bytes32 subnode = _subnode(node, p.label);
            if (_subdomainVersion[subnode] == 0)
                r.subdomainLabels.push(p.label);
            _subdomainVersion[subnode] = p.linksVersion;
        } else if (p.kind == ChangeKind.RemoveSubdomain) {
            _removeSubdomainLabel(r, node, p.label);
        } else if (p.kind == ChangeKind.Transfer) {
            r.offeredTo = address(0);
        }
        delete r.pending;
        emit ChangeApplied(node, p.kind);
    }

    function _drop(bytes32 node, Record storage r) private {
        ChangeKind kind = r.pending.kind;
        Payment memory payment = r.payment;
        refunds[payment.payer] += payment.amount;
        registrarCredits[payment.payer] += payment.credits;
        delete r.payment;
        delete r.pending;
        emit Refunded(node, payment.payer, payment.amount, payment.credits);
        emit ChangeDropped(node, kind);
    }

    function _effective(
        Record storage r
    ) private view returns (Core memory c, Change memory p) {
        c = r.core;
        p = r.pending;
        if (_due(p)) {
            c = _applied(c, p, r.payment.numYears);
            delete p;
        }
    }

    function _effectiveSubdomainVersion(
        Record storage r,
        bytes32 subnode
    ) private view returns (uint32) {
        Change memory p = r.pending;
        if (!_due(p)) return _subdomainVersion[subnode];
        if (p.kind == ChangeKind.Register || p.kind == ChangeKind.Takeover)
            return 0;
        if (
            (p.kind == ChangeKind.SetSubdomain ||
                p.kind == ChangeKind.RemoveSubdomain) &&
            _subnode(_parentOf[subnode], p.label) == subnode
        ) return p.linksVersion;
        return _subdomainVersion[subnode];
    }

    function _due(Change memory p) private view returns (bool) {
        if (p.kind == ChangeKind.None || block.timestamp < p.effectiveAt)
            return false;
        if (p.kind != ChangeKind.Register && p.kind != ChangeKind.Takeover)
            return true;
        return
            _confirmedAt[0] >= p.effectiveAt &&
            _confirmedAt[1] >= p.effectiveAt;
    }

    function _applied(
        Core memory c,
        Change memory p,
        uint8 numYears
    ) private pure returns (Core memory) {
        if (p.kind == ChangeKind.Register || p.kind == ChangeKind.Takeover) {
            uint64[2] memory none;
            return
                Core({
                    owner: p.account,
                    token: p.token,
                    period: p.period,
                    paidUntil: p.effectiveAt + uint64(numYears) * YEAR,
                    linksVersion: p.linksVersion,
                    withdrawnAt: none
                });
        }
        if (p.kind == ChangeKind.SetLinks) c.linksVersion = p.linksVersion;
        else if (p.kind == ChangeKind.SetPeriod) c.period = p.period;
        else if (p.kind == ChangeKind.Transfer) c.owner = p.account;
        return c;
    }

    function _state(
        Core memory c,
        Change memory p
    ) private view returns (State) {
        bool registered = c.owner != address(0) &&
            block.timestamp <= c.paidUntil + GRACE_PERIOD;
        if (!registered)
            return
                p.kind == ChangeKind.Register || p.kind == ChangeKind.Takeover
                    ? State.Pending
                    : State.Unregistered;
        if (block.timestamp > c.paidUntil) return State.Expired;
        return _verified(c) ? State.Verified : State.Unverified;
    }

    function _verified(Core memory c) private view returns (bool) {
        for (uint8 i; i < 2; ++i) {
            if (
                c.withdrawnAt[i] != 0 ||
                _confirmedAt[i] + CONFIRMATION_VALIDITY < block.timestamp
            ) return false;
        }
        return true;
    }

    function _ownedRecord(bytes32 node) private returns (Record storage r) {
        r = _settle(node);
        if (r.core.owner != _actor()) revert NotOwner();
        _requireRegistered(r);
        if (r.pending.kind != ChangeKind.None)
            revert ChangePending(r.pending.kind);
    }

    function _requireRegistered(Record storage r) private view {
        State s = _state(r.core, r.pending);
        if (s != State.Verified && s != State.Unverified) revert WrongState(s);
    }

    function _requestOwnerChange(
        bytes32 node,
        Record storage r,
        ChangeKind kind,
        address account,
        uint64 period,
        uint32 linksVersion,
        string memory label
    ) private {
        _request(
            node,
            r,
            Change({
                kind: kind,
                requestedAt: uint64(block.timestamp),
                effectiveAt: uint64(block.timestamp) + r.core.period,
                account: account,
                token: bytes32(0),
                period: period,
                linksVersion: linksVersion,
                label: label
            })
        );
    }

    function _request(
        bytes32 node,
        Record storage r,
        Change memory change
    ) private {
        r.pending = change;
        emit ChangeRequested(
            node,
            change.kind,
            change.account,
            change.effectiveAt
        );
    }

    function _stageLinks(
        bytes32 node,
        Text[] calldata links
    ) private returns (uint32 version) {
        if (links.length > MAX_LINKS) revert TooManyLinks();
        version = ++_lastVersion;
        for (uint256 i; i < links.length; ++i) {
            _texts[node][version][links[i].key] = links[i].value;
        }
    }

    function _escrow(Record storage r, uint8 numYears) private {
        r.payment = _pay(numYears);
        _reserved += r.payment.amount;
    }

    function _pay(uint8 numYears) private returns (Payment memory payment) {
        if (numYears == 0 || numYears > MAX_YEARS)
            revert InvalidYears(numYears);
        address payer = _payer();
        payment.payer = payer;
        payment.numYears = numYears;
        if (msg.value == 0) {
            uint256 available = registrarCredits[payer];
            if (available < numYears)
                revert InsufficientCredits(numYears, available);
            registrarCredits[payer] = available - numYears;
            payment.credits = numYears;
            return payment;
        }
        uint256 cost = price(numYears);
        if (msg.value < cost) revert InsufficientPayment(cost, msg.value);
        payment.amount = cost;
    }

    function _refundExcess(uint256 cost) private {
        if (msg.value > cost) _send(_payer(), msg.value - cost);
    }

    function _send(address to, uint256 amount) private {
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    function _checkConfirmations(
        string memory domain,
        bytes32 token,
        Confirmation[2] calldata confirmations
    ) private view {
        for (uint8 i; i < 2; ++i) {
            Confirmation calldata c = confirmations[i];
            bool fresh = c.checkedAt <= block.timestamp &&
                c.checkedAt + CONFIRMATION_MAX_AGE >= block.timestamp;
            if (
                !fresh ||
                _oracles[i] == address(0) ||
                !SignatureChecker.isValidSignatureNow(
                    _oracles[i],
                    confirmationDigest(domain, token, c.checkedAt),
                    c.signature
                )
            ) revert InvalidConfirmation(i);
        }
    }

    function _checkPeriod(uint64 period) private pure {
        if (period < MIN_PERIOD || period > MAX_PERIOD)
            revert InvalidPeriod(period);
    }

    function _clearSubdomains(Record storage r, bytes32 node) private {
        string[] storage labels = r.subdomainLabels;
        for (uint256 i; i < labels.length; ++i) {
            delete _subdomainVersion[_subnode(node, labels[i])];
        }
        delete r.subdomainLabels;
    }

    function _removeSubdomainLabel(
        Record storage r,
        bytes32 node,
        string memory label
    ) private {
        bytes32 subnode = _subnode(node, label);
        delete _subdomainVersion[subnode];
        string[] storage labels = r.subdomainLabels;
        uint256 last = labels.length - 1;
        for (uint256 i; i <= last; ++i) {
            if (_subnode(node, labels[i]) != subnode) continue;
            labels[i] = labels[last];
            labels.pop();
            return;
        }
    }

    function _withLabel(
        string[] memory labels,
        string memory label
    ) private pure returns (string[] memory added) {
        added = new string[](labels.length + 1);
        for (uint256 i; i < labels.length; ++i) added[i] = labels[i];
        added[labels.length] = label;
    }

    function _withoutLabel(
        string[] memory labels,
        string memory label
    ) private pure returns (string[] memory kept) {
        kept = new string[](labels.length - 1);
        uint256 k;
        for (uint256 i; i < labels.length; ++i) {
            if (keccak256(bytes(labels[i])) != keccak256(bytes(label)))
                kept[k++] = labels[i];
        }
    }

    function _subnode(
        bytes32 node,
        string memory label
    ) private pure returns (bytes32) {
        bytes memory b = bytes(label);
        return keccak256(abi.encodePacked(node, _labelHash(b, 0, b.length)));
    }

    function _labelHash(
        bytes memory b,
        uint256 start,
        uint256 end
    ) private pure returns (bytes32 h) {
        uint256 len = end - start;
        if (len == 0 || len > 63 || b[start] == "-" || b[end - 1] == "-")
            revert InvalidLabel();
        if (
            len >= 4 &&
            b[start] == "x" &&
            b[start + 1] == "n" &&
            b[start + 2] == "-" &&
            b[start + 3] == "-"
        ) revert InvalidLabel();
        for (uint256 i = start; i < end; ++i) {
            bytes1 ch = b[i];
            if (
                !((ch >= "a" && ch <= "z") ||
                    (ch >= "0" && ch <= "9") ||
                    ch == "-")
            ) revert InvalidLabel();
        }
        assembly {
            h := keccak256(add(add(b, 32), start), len)
        }
    }

    function _oracleIndex(address account) private view returns (uint8) {
        if (account == _oracles[0]) return 0;
        if (account == _oracles[1]) return 1;
        revert NotOracle();
    }

    function _actor() private view returns (address) {
        return msg.sender == address(this) ? _relaySigner : msg.sender;
    }

    function _payer() private view returns (address) {
        return msg.sender == address(this) ? _relayCaller : msg.sender;
    }

    function _hashTyped(bytes32 structHash) private view returns (bytes32) {
        return
            keccak256(
                abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash)
            );
    }
}
